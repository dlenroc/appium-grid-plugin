import type { AppiumServer } from '@appium/types';
import { isProtocolResponseEnvelope, promoteAppiumOptionsForObject } from '@appium/base-driver';
import { logger, tempDir, util, zip } from '@appium/support';
import type { IRouter, Request, Response } from 'express';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { EventPublisher } from './EventPublisher.js';
import type { Capabilities, NodeStatus, SessionClosedReason, Slot } from './types.js';

const SECRET_HEADER = 'x-registration-secret';
const RETRY_EXCEPTION = 'org.openqa.selenium.RetrySessionRequestException';
const NOT_CREATED_EXCEPTION = 'org.openqa.selenium.SessionNotCreatedException';
const HEARTBEAT_PERIOD = 60_000;

export type W3CCapabilities = {
  alwaysMatch?: Capabilities;
  firstMatch?: Capabilities[];
};

export type AppiumDriver = {
  executeCommand(command: string, ...args: unknown[]): Promise<unknown>;
  sessionExists(sessionId: string): boolean;
};

export type SlotOptions = {
  stereotype: Capabilities;
  capabilities: Capabilities;
};

type NodeOptions = {
  basePath: string;
  externalUri: string;
  eventBus: string;
  registrationSecret: string;
  gridUrl: string | undefined;
  slots: SlotOptions[];
  sessionTimeout: number;
};

export class Node {
  readonly #log = logger.getLogger('GridNode');
  readonly #options: NodeOptions;
  readonly #status: NodeStatus;
  readonly #secretFrame: string;
  readonly #publisher: EventPublisher;
  /** Slots of Selenium Grid requests, by the capabilities object passed to createSession. */
  readonly #gridRequests = new WeakMap<object, Slot>();
  readonly #uploads = new Map<string, string>();
  readonly #slotCapabilities = new Map<string, Capabilities>();
  #appium: AppiumDriver | undefined;
  /** The slot reserved for the Selenium Grid request being served. */
  #reserved: Slot | undefined;
  #contactedByGrid = false;
  #registration: NodeJS.Timeout | undefined;
  #heartbeat: NodeJS.Timeout;
  #stopping = false;
  #statusPending = false;

  constructor(server: AppiumServer, options: NodeOptions) {
    this.#options = options;
    this.#secretFrame = JSON.stringify(options.registrationSecret);

    const nodeId = crypto.randomUUID();
    this.#status = {
      nodeId,
      externalUri: options.externalUri,
      maxSessions: 1,
      slots: options.slots.map(({ stereotype, capabilities }) => {
        const id = crypto.randomUUID();
        // Appium needs platformName, and Selenium Grid lets a request leave it out.
        const { platformName } = stereotype;
        this.#slotCapabilities.set(
          id,
          platformName == null ? capabilities : { platformName, ...capabilities }
        );
        return {
          id: { hostId: nodeId, id },
          lastStarted: new Date(0).toISOString(),
          session: null,
          stereotype,
        };
      }),
      availability: 'UP',
      heartbeatPeriod: HEARTBEAT_PERIOD,
      sessionTimeout: options.sessionTimeout,
      version: 'Appium',
      osInfo: { arch: os.arch(), name: os.type(), version: os.release() },
    };

    // Runs before Appium's own routes and its 404 handler.
    this.#addRoutes(server.frontRouter);
    if (options.gridUrl) {
      this.#addBiDiProxy(server);
    }

    this.#publisher = new EventPublisher(options.eventBus, this.#log, () => {
      this.#log.info(`Registering ${options.externalUri} with ${options.eventBus}`);
      this.#register();
    });
    this.#log.info(`Connecting to ${options.eventBus}`);
    this.#publisher.connect();

    this.#heartbeat = setInterval(() => {
      this.reconcile();
      this.#publish('node-heartbeat', this.#status);
    }, HEARTBEAT_PERIOD).unref();

    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => void this.shutdown());
    }
  }

  getStatus(): NodeStatus {
    return this.#status;
  }

  /** Called on every Appium request the plugin sees; the version comes from Appium's /status. */
  attach(appium: AppiumDriver, version?: string): void {
    this.#appium ??= appium;
    if (version && this.#status.version !== `Appium ${version}`) {
      this.#status.version = `Appium ${version}`;
      this.#publishStatus();
    }
  }

  reconcile(): void {
    const appium = this.#appium;
    const stale = this.#status.slots.filter(
      (slot) => slot.session && appium && !appium.sessionExists(slot.session.sessionId)
    );
    stale.forEach((slot) => this.#close(slot, 'QUIT_COMMAND'));
    if (stale.length) {
      this.#completeDrainIfIdle();
    }
  }

  fireSessionEvent(sessionId: string, eventType: string, payload: unknown) {
    const timestamp = new Date().toISOString();
    this.#publish('session-event', {
      sessionId,
      eventType,
      nodeId: this.#status.nodeId,
      nodeUri: this.#status.externalUri,
      timestamp,
      payload: payload && typeof payload === 'object' ? payload : {},
    });
    return { success: true, eventType, timestamp };
  }

  async uploadFile(sessionId: string, base64Zip: string): Promise<string> {
    let root = this.#uploads.get(sessionId);
    if (!root) {
      root = await tempDir.openDir();
      this.#uploads.set(sessionId, root);
    }

    const target = await mkdtemp(path.join(root, 'upload-'));
    const archive = path.join(root, `${path.basename(target)}.zip`);
    await writeFile(archive, Buffer.from(base64Zip, 'base64'));
    try {
      await zip.extractAllTo(archive, target);
    } finally {
      await rm(archive, { force: true });
    }

    const files = await readdir(target);
    if (files.length !== 1) {
      throw new Error(`Expected there to be only 1 file. There were: ${files.length}`);
    }

    return path.join(target, files[0]!);
  }

  onSessionCreated(sessionId: string, request: W3CCapabilities, capabilities: Capabilities): void {
    const fromGrid = this.#gridRequests.get(request);
    let slot = fromGrid;

    if (!slot) {
      const free = this.#status.slots.filter((it) => !it.session && it !== this.#reserved);
      slot = pickSlot(free, { ...request.firstMatch?.[0], ...request.alwaysMatch });

      if (!slot) {
        this.#log.warn(
          `Session ${sessionId} was created outside Selenium Grid and no slot is free to track it`
        );
        return;
      }

      this.#log.info(
        `Session ${sessionId} was created outside Selenium Grid, marking slot ${slot.id.id} busy`
      );
    }

    const start = new Date().toISOString();
    slot.lastStarted = start;
    slot.session = {
      capabilities,
      sessionId,
      start,
      stereotype: slot.stereotype,
      uri: this.#status.externalUri,
    };
    this.#publish('session-created', {
      sessionId,
      nodeId: this.#status.nodeId,
      nodeUri: this.#status.externalUri,
      sessionUri: this.#status.externalUri,
      capabilities,
      stereotype: slot.stereotype,
      startTime: start,
    });

    // Selenium Grid records its own sessions from the response.
    if (!fromGrid) {
      this.#publishStatus();
    }
  }

  onSessionClosed(sessionId: string, reason: SessionClosedReason): void {
    this.#releaseUploads(sessionId);
    const slot = this.#findSlot(sessionId);
    if (slot) {
      this.#close(slot, reason);
      this.#completeDrainIfIdle();
    }
  }

  async shutdown(): Promise<void> {
    if (this.#stopping) {
      return;
    }

    this.#stopping = true;
    clearInterval(this.#heartbeat);
    clearInterval(this.#registration);
    this.#drain();

    // Appium tears sessions down after the event bus is closed.
    for (const slot of this.#status.slots) {
      this.#close(slot, 'NODE_REMOVED');
    }

    this.#publish('node-drain-complete', this.#status.nodeId);
    await this.#publisher.close();
  }

  #close(slot: Slot, reason: SessionClosedReason): void {
    const session = slot.session;
    if (!session) {
      return;
    }

    slot.session = null;
    this.#releaseUploads(session.sessionId);

    this.#log.info(`Session ${session.sessionId} closed (${reason}), slot ${slot.id.id} is free`);
    this.#publish('session-closed', {
      sessionId: session.sessionId,
      reason,
      nodeId: this.#status.nodeId,
      nodeUri: this.#status.externalUri,
      capabilities: session.capabilities,
      startTime: session.start,
      endTime: new Date().toISOString(),
    });
  }

  #releaseUploads(sessionId: string): void {
    const uploads = this.#uploads.get(sessionId);
    if (uploads) {
      this.#uploads.delete(sessionId);
      void rm(uploads, { recursive: true, force: true }).catch(() => {});
    }
  }

  #addRoutes(router: IRouter): void {
    const basePath = this.#options.basePath;
    const route = (path: string) => `${basePath}/se/grid/node${path}`;

    router.get(`${basePath}/status`, (req: Request, _: Response, next: () => void) => {
      if (/^selenium\//i.test(req.get('user-agent') ?? '')) {
        this.#contactedByGrid = true;
      }
      next();
    });

    router.get(route('/status'), (_: Request, res: Response) => {
      res.json(this.#status);
    });

    router.get(`${basePath}/readyz`, (_: Request, res: Response) => {
      res.status(this.#publisher.ready ? 200 : 503).end();
    });

    router.use(route(''), (req: Request, res: Response, next: () => void) => {
      if ((req.get(SECRET_HEADER) ?? '') === this.#options.registrationSecret) {
        next();
        return;
      }

      this.#log.warn(`Rejected ${req.method} ${req.originalUrl}: bad registration secret`);
      w3cError(res, 401, 'unknown error', `Unauthorized access attempted to ${req.originalUrl}`);
    });

    router.post(route('/session'), (req: Request, res: Response) => this.#newSession(req, res));

    router.get(route('/session/:sessionId'), (req: Request, res: Response) => {
      const id = String(req.params['sessionId']);
      const session = this.#findSlot(id)?.session;
      if (session) {
        res.json({ value: session });
      } else {
        w3cError(res, 404, 'invalid session id', `Cannot find session with id: ${id}`);
      }
    });

    router.delete(route('/session/:sessionId'), async (req: Request, res: Response) => {
      const id = String(req.params['sessionId']);
      if (!this.#findSlot(id) && !this.#appium?.sessionExists(id)) {
        w3cError(res, 404, 'invalid session id', `Cannot find session with id: ${id}`);
        return;
      }

      try {
        await this.#execute('deleteSession', id);
        res.json({ value: null });
      } catch (error) {
        w3cError(res, 500, 'unknown error', messageOf(error));
      }
    });

    router.get(route('/owner/:sessionId'), (req: Request, res: Response) => {
      res.json({ value: !!this.#findSlot(String(req.params['sessionId'])) });
    });

    router.post(route('/drain'), (_: Request, res: Response) => {
      this.#drain();
      res.json({ value: null });
    });
  }

  async #newSession(req: Request, res: Response): Promise<void> {
    const fail = (error: string, message: string) => {
      res.json({ value: { exception: { error, message } } });
    };

    if (this.#status.availability !== 'UP' || !this.#appium) {
      fail(RETRY_EXCEPTION, 'The node is not ready to accept new sessions.');
      return;
    }

    if (this.#reserved || this.#status.slots.some((it) => it.session)) {
      fail(RETRY_EXCEPTION, 'The device is busy.');
      return;
    }

    // Selenium Grid has already matched the request against these slots.
    const capabilities: Capabilities = req.body?.desiredCapabilities ?? {};
    const slot = pickSlot(this.#status.slots, capabilities)!;
    this.#reserved = slot;

    // Selenium Grid gives up after its session timeout and closes the connection.
    let abandoned = false;
    res.once('close', () => {
      abandoned = !res.writableFinished;
    });

    try {
      const request = {
        alwaysMatch: withSlotCapabilities(
          this.#slotCapabilities.get(slot.id.id) ?? {},
          capabilities
        ),
        firstMatch: [{}],
      };
      this.#gridRequests.set(request, slot);
      const [sessionId, sessionCapabilities] = (await this.#execute('createSession', request)) as [
        string,
        Capabilities,
      ];

      if (abandoned) {
        this.#log.warn(`Selenium Grid stopped waiting for session ${sessionId}, deleting it`);
        await this.#execute('deleteSession', sessionId).catch(() => {});
        return;
      }

      this.#rewriteWebSocketUrl(sessionId, sessionCapabilities);
      const downstream = { value: { sessionId, capabilities: sessionCapabilities } };

      res.json({
        value: {
          sessionResponse: {
            session: slot.session,
            downstreamEncodedResponse: Buffer.from(JSON.stringify(downstream)).toString('base64'),
          },
        },
      });
    } catch (error) {
      fail(NOT_CREATED_EXCEPTION, messageOf(error));
    } finally {
      this.#reserved = undefined;
      if (this.#statusPending) {
        this.#publishStatus();
      }
    }
  }

  async #execute(command: string, ...args: unknown[]): Promise<unknown> {
    if (!this.#appium) {
      throw new Error('Appium is not ready yet');
    }

    const result = await this.#appium.executeCommand(command, ...args);
    if (isProtocolResponseEnvelope(result)) {
      const envelope = result as { value?: unknown; error?: unknown };
      if (envelope.error) {
        throw envelope.error;
      }

      return envelope.value;
    }

    return result;
  }

  #findSlot(sessionId: string): Slot | undefined {
    return this.#status.slots.find((slot) => slot.session?.sessionId === sessionId);
  }

  #drain(): void {
    if (this.#status.availability === 'DRAINING') {
      return;
    }

    this.#log.info('Draining');
    this.#status.availability = 'DRAINING';
    this.#publish('node-drain-started', this.#status.nodeId);
    this.#publishStatus();
    this.#completeDrainIfIdle();
  }

  #completeDrainIfIdle(): void {
    if (
      this.#status.availability !== 'DRAINING' ||
      this.#stopping ||
      this.#reserved ||
      this.#status.slots.some((slot) => slot.session)
    ) {
      return;
    }

    this.#log.info('Drain complete, stopping Appium');
    process.kill(process.pid, 'SIGTERM');
  }

  #rewriteWebSocketUrl(sessionId: string, capabilities: Capabilities): void {
    const gridUrl = this.#options.gridUrl;
    if (!gridUrl || typeof capabilities['webSocketUrl'] !== 'string') {
      return;
    }

    const url = new URL(gridUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = `${url.pathname.replace(/\/$/, '')}/session/${sessionId}/se/bidi`;
    capabilities['webSocketUrl'] = url.toString();
  }

  /** Serves `/session/{id}/se/bidi` with Appium's own `/bidi/{id}` handler. */
  #addBiDiProxy(server: AppiumServer): void {
    const basePath = this.#options.basePath;
    const proxy = {
      handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const target = server.webSocketsMapping[`${basePath}/bidi/:sessionId`];
        const pathname = new URL(req.url ?? '', 'http://localhost').pathname;
        const sessionId = /\/session\/([^/]+)\/se\/bidi$/.exec(pathname)?.[1];

        if (!target || !sessionId || !this.#findSlot(sessionId)) {
          socket.destroy();
          return;
        }

        req.url = `${basePath}/bidi/${sessionId}`;
        target.handleUpgrade(req, socket, head, (ws) => {
          target.emit('connection', ws, req);
        });
      },
    };

    void server.addWebSocketHandler(`${basePath}/session/:sessionId/se/bidi`, proxy as never);
  }

  /** Selenium Grid reads `/status` once it accepts the node, so announce until then. */
  #register(): void {
    this.#contactedByGrid = false;
    clearInterval(this.#registration);

    const startedAt = Date.now();
    let warned = false;
    const announce = () => {
      if (this.#contactedByGrid || this.#stopping) {
        clearInterval(this.#registration);
        return;
      }

      this.#publishStatus();
      if (!warned && Date.now() - startedAt >= 30_000) {
        warned = true;
        this.#log.warn(
          `Selenium Grid has not contacted ${this.#options.externalUri} yet. Check that the hub can ` +
            `reach that URL and that the registration secret matches the hub's.`
        );
      }
    };

    announce();
    this.#registration = setInterval(announce, 5_000).unref();
  }

  /**
   * Selenium Grid replaces its slot state with a node-status, reservations included,
   * so hold it back while a Selenium Grid request is being served.
   */
  #publishStatus(): void {
    this.#statusPending = !!this.#reserved;
    if (!this.#statusPending) {
      this.#publish('node-status', this.#status);
    }
  }

  #publish(event: string, data: unknown): void {
    if (this.#publisher.ready) {
      this.#publisher.publish([
        event,
        this.#secretFrame,
        crypto.randomUUID(),
        JSON.stringify(data),
      ]);
    }
  }
}

function w3cError(res: Response, status: number, error: string, message: string): void {
  res.status(status).json({ value: { error, message, stacktrace: '' } });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const APP_CAPABILITIES = ['appium:app', 'appium:appPackage', 'appium:bundleId'];

/**
 * The first slot whose stereotype agrees with the request, else the first slot.
 * Selenium Grid has done the full matching; this only tells a node's slots apart.
 */
function pickSlot(slots: Slot[], requested: Capabilities): Slot | undefined {
  return slots.find((slot) => matches(slot.stereotype, requested)) ?? slots[0];
}

function matches(stereotype: Capabilities, requested: Capabilities): boolean {
  const browserName = requested['browserName'];
  if (browserName && !hasApp(requested) && !same(stereotype['browserName'], browserName)) {
    return false;
  }

  return Object.keys(stereotype).every(
    (name) =>
      !(name in requested) ||
      name.toLowerCase().includes('options') ||
      same(stereotype[name], requested[name])
  );
}

function same(offered: unknown, requested: unknown): boolean {
  return typeof offered === 'string' && typeof requested === 'string'
    ? offered.toLowerCase() === requested.toLowerCase()
    : isDeepStrictEqual(offered, requested);
}

/** The request wins; options objects merge one level deep, joining `args` and `extensions`. */
function withSlotCapabilities(own: Capabilities, requested: Capabilities): Capabilities {
  const slot: Capabilities = promoteAppiumOptionsForObject(own);
  const request: Capabilities = promoteAppiumOptionsForObject(requested);
  const merged: Capabilities = { ...slot, ...request };
  for (const [name, value] of Object.entries(request)) {
    const base = slot[name];
    if (util.isPlainObject(base) && util.isPlainObject(value)) {
      const options: Record<string, unknown> = { ...base, ...value };
      for (const list of ['args', 'extensions']) {
        if (Array.isArray(base[list]) && Array.isArray(value[list])) {
          options[list] = [...new Set([...base[list], ...value[list]])];
        }
      }

      merged[name] = options;
    }
  }

  return merged;
}

function hasApp(capabilities: Capabilities): boolean {
  return APP_CAPABILITIES.some((name) => capabilities[name] != null && capabilities[name] !== '');
}
