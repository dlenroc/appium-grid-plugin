import type { AppiumServer } from '@appium/types';
import { DELETE_SESSION_COMMAND, errors, isProtocolResponseEnvelope, METHOD_MAP } from '@appium/base-driver';
import { logger, tempDir, util, zip } from '@appium/support';
import type { IRouter, Request, Response } from 'express';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { EventPublisher } from './EventPublisher.js';
import type * as Health from './health.js';
import { messageOf, NodeHealth, type HealthStatus } from './NodeHealth.js';
import { matchingSlot, slotCapabilities, withSlotCapabilities } from './slots.js';
import type { Capabilities, NodeStatus, SessionClosedReason, Slot } from './types.js';

const SECRET_HEADER = 'x-registration-secret';
const RETRY_EXCEPTION = 'org.openqa.selenium.RetrySessionRequestException';
const NOT_CREATED_EXCEPTION = 'org.openqa.selenium.SessionNotCreatedException';
const HEARTBEAT_PERIOD = 60_000;
/** Selenium Grid's SessionEventData accepts these event types. */
const EVENT_TYPE = /^[a-zA-Z][a-zA-Z0-9:._-]*$/;
/** How long the node announces itself, as Selenium's --register-period; heartbeats register it later. */
const REGISTER_PERIOD = 120_000;

export type W3CCapabilities = {
  alwaysMatch?: Capabilities;
  firstMatch?: Capabilities[];
};

export type AppiumDriver = {
  executeCommand(command: string, ...args: unknown[]): Promise<unknown>;
  sessionExists(sessionId: string): boolean;
  proxyActive(sessionId: string): boolean;
  proxyRouteIsAvoided(sessionId: string, method: string, url: string, body?: unknown): boolean;
};

type Route = { method: string; path: string; params: string[] };

/** Session commands with their route, the first for each, to forward them as Appium's HTTP layer does. */
const ROUTES = new Map<string, Route>();
for (const [path, methods] of Object.entries(METHOD_MAP)) {
  for (const [method, spec] of Object.entries(methods)) {
    const { command, payloadParams } = spec as {
      command?: string;
      payloadParams?: { required?: unknown[]; optional?: unknown[] };
    };
    const { required = [], optional = [] } = payloadParams ?? {};
    // Routes that take one of several sets of parameters can't be told apart from the arguments.
    if (command && path.includes(':sessionId') && !ROUTES.has(command) && !required.some(Array.isArray)) {
      ROUTES.set(command, { method, path, params: [...required, ...optional] as string[] });
    }
  }
}

export type SlotOptions = {
  stereotype: Capabilities;
  capabilities: Capabilities;
};

type NodeOptions = {
  basePath: string;
  externalUri: string;
  /** Where the node itself reaches Appium, to wait for it at startup. */
  localUri: string;
  eventBus: string;
  registrationSecret: string;
  gridUrl: string | undefined;
  slots: SlotOptions[];
  sessionTimeout: number;
  defaultCapabilities: Capabilities;
  health: { setup: Health.HealthSetup; options: Record<string, unknown> } | undefined;
};

type TestOutcome = Health.TestEnd['outcome'];

/** A session the node knows of. */
type Tracked = {
  /**
   * Its slot; none for a session created on Appium directly when no slot was free, which
   * keeps the node busy all the same.
   */
  readonly slot: Slot | undefined;
  /** What the test asked for: Selenium Grid's request, or the client's own. */
  readonly requested: Capabilities;
  /**
   * Its end runs afterTest hooks: not for sessions created on Appium directly, as without the
   * plugin, nor for sessions the node deletes because the client never got them.
   */
  hooks: boolean;
  /**
   * `starting` until Selenium Grid gets the session; `quitting` while a deleteSession runs
   * (Appium drops the session from its list before the driver's teardown ends); `closing` while
   * its afterTest hooks run (the slot stays busy).
   */
  state: 'starting' | 'running' | 'quitting' | 'closing';
  /** The folder of its uploaded files. */
  uploads: string | undefined;
  /** How a starting session ended; the request being served frees its slot. */
  lost: { reason: SessionClosedReason; error: Error } | undefined;
};

/** The Selenium Grid request being served. */
type Starting = { readonly slot: Slot; readonly requested: Capabilities; request?: object };

export class Node {
  readonly #log = logger.getLogger('GridNode');
  readonly #options: NodeOptions;
  readonly #status: NodeStatus;
  readonly #secretFrame: string;
  readonly #secretDigest: Buffer;
  readonly #publisher: EventPublisher;
  /** By session id. */
  readonly #sessions = new Map<string, Tracked>();
  readonly #slotCapabilities = new Map<string, Capabilities>();
  #appium: AppiumDriver | undefined;
  /** One Selenium Grid request is served at a time; its slot is reserved meanwhile. */
  #starting: Starting | undefined;
  /** Selenium Grid has read `/status` since the node last registered. */
  #contactedByGrid = false;
  /** Selenium Grid has read `/status` since Appium started. */
  #knownToGrid = false;
  #registration: NodeJS.Timeout | undefined;
  #heartbeat: NodeJS.Timeout;
  #stopping = false;
  #statusPending = false;

  readonly #health: NodeHealth | undefined;
  #joined = false;
  #registrationDeferred = false;

  constructor(server: AppiumServer, options: NodeOptions) {
    this.#options = options;
    this.#secretFrame = JSON.stringify(options.registrationSecret);
    this.#secretDigest = sha256(options.registrationSecret);

    const nodeId = crypto.randomUUID();
    this.#status = {
      nodeId,
      externalUri: options.externalUri,
      maxSessions: 1,
      slots: options.slots.map(({ stereotype, capabilities }) => {
        const id = crypto.randomUUID();
        this.#slotCapabilities.set(id, slotCapabilities(stereotype, capabilities));
        return {
          id: { hostId: nodeId, id },
          lastStarted: new Date(0).toISOString(),
          session: null,
          stereotype,
        };
      }),
      // With a health module the node joins Selenium Grid once its device is ready.
      availability: options.health ? 'DOWN' : 'UP',
      heartbeatPeriod: HEARTBEAT_PERIOD,
      sessionTimeout: options.sessionTimeout,
      version: 'Appium',
      // Selenium Grid's UI picks its logo by name, and expects Java's os.name for macOS.
      osInfo: {
        arch: os.arch(),
        name: process.platform === 'darwin' ? 'Mac OS X' : os.type(),
        version: os.release(),
      },
    };

    // Runs before Appium's own routes and its 404 handler.
    this.#addRoutes(server.frontRouter);
    if (options.gridUrl) {
      this.#addBiDiProxy(server);
      this.#addCdpProxy(server);
    }

    this.#health = options.health ? this.#createHealth() : undefined;
    this.#publisher = new EventPublisher(options.eventBus, this.#log, () => {
      if (this.#status.availability === 'DOWN') {
        // Selenium Grid ignores a node that registers DOWN.
        this.#registrationDeferred = true;
        return;
      }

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

  /** Runs the health module, then its first check once Appium is ready. */
  async startHealth(): Promise<void> {
    const health = this.#health;
    if (!health) {
      return;
    }

    // Set together with #health.
    const { setup, options } = this.#options.health!;
    try {
      await health.setup(setup, options);
    } catch (error) {
      throw new Error(`The grid plugin's health module threw: ${messageOf(error)}`);
    }
    void this.#waitForAppium()
      .then(() => health.start())
      .catch((error: unknown) => this.#log.error(`The health module stopped: ${messageOf(error)}`));
  }

  /** What `/status` shows about the node's health. */
  getHealth(): HealthStatus | undefined {
    return this.#health?.getStatus();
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
    if (!appium) {
      return;
    }

    const stale = [...this.#sessions].filter(
      ([id, it]) => (it.state === 'starting' || it.state === 'running') && !appium.sessionExists(id)
    );
    // Gone without a quit the plugin saw, e.g. after --session-override.
    for (const [id, it] of stale) {
      if (it.state === 'starting') {
        this.#lose(id, it, 'QUIT_COMMAND');
      } else if (it.slot) {
        void this.#endTest(id, 'QUIT_COMMAND', 'lost');
      } else {
        this.onSessionClosed(id, 'QUIT_COMMAND', 'lost');
      }
    }
  }

  /** A session that Selenium Grid created and the node tracks. */
  isGridSession(sessionId: string): boolean {
    const tracked = this.#sessions.get(sessionId);
    return !!tracked?.slot && tracked.hooks;
  }

  fireSessionEvent(sessionId: string, eventType: unknown, payload: unknown) {
    // As LocalNode and SessionEventData, so that Selenium Grid's listeners can read the event.
    if (typeof eventType !== 'string' || !EVENT_TYPE.test(eventType)) {
      throw new errors.UnknownError(
        'Event type must start with a letter and contain only alphanumeric characters, ' +
          `colons, dots, underscores, or hyphens. Got: ${String(eventType)}`
      );
    }
    payload = util.isPlainObject(payload) ? payload : {};
    if (Object.values(payload as object).includes(null)) {
      throw new errors.UnknownError('Event payload values must not be null');
    }

    const timestamp = new Date().toISOString();
    this.#publish('session-event', {
      sessionId,
      eventType,
      nodeId: this.#status.nodeId,
      nodeUri: this.#status.externalUri,
      timestamp,
      payload,
    });
    return { success: true, eventType, timestamp };
  }

  async uploadFile(sessionId: string, base64Zip: string): Promise<string> {
    // Set: GridPlugin passes only Selenium Grid sessions.
    const tracked = this.#sessions.get(sessionId)!;
    let root = tracked.uploads;
    if (!root) {
      const created = await tempDir.openDir();
      // Another upload of this session may have made its folder meanwhile.
      root = tracked.uploads ?? created;
      if (root === created) {
        tracked.uploads = root;
      } else {
        await rm(created, { recursive: true, force: true });
      }
    }

    try {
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
    } finally {
      // A quit during the upload found no folder to remove, or removed it too early.
      // Set: Selenium Grid sessions are created through the plugin.
      if (!this.#appium!.sessionExists(sessionId)) {
        this.#releaseUploads(tracked);
        await rm(root, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  onSessionCreated(sessionId: string, request: W3CCapabilities, capabilities: Capabilities): void {
    if (this.#health?.owns(request)) {
      return;
    }

    // Exact: Selenium Grid's createSession runs inside the request being served.
    const fromGrid = this.#starting?.request === request ? this.#starting : undefined;
    if (fromGrid) {
      // As LocalNode.createExternalSession: the requested capabilities under the session's, but
      // not a requested webSocketUrl the session didn't give.
      for (const [name, value] of Object.entries(fromGrid.requested)) {
        if (!(name in capabilities) && name !== 'webSocketUrl') {
          capabilities[name] = value;
        }
      }
      // Before Selenium Grid sees the capabilities: in the event, the slot and the response.
      this.#rewriteWebSocketUrl(sessionId, capabilities);
      this.#addCdpUrl(sessionId, capabilities);
    }

    let slot = fromGrid?.slot;
    const requested = fromGrid?.requested ?? { ...request.firstMatch?.[0], ...request.alwaysMatch };

    if (!slot) {
      const free = this.#status.slots.filter((it) => !it.session && it !== this.#starting?.slot);
      slot = matchingSlot(free, requested) ?? free[0];

      if (!slot) {
        this.#log.warn(
          `Session ${sessionId} was created outside Selenium Grid and no slot is free to track it; ` +
            `the node takes no test until it ends`
        );
        this.#sessions.set(sessionId, {
          slot: undefined,
          requested,
          hooks: false,
          state: 'running',
          uploads: undefined,
          lost: undefined,
        });
        return;
      }

      this.#log.info(
        `Session ${sessionId} was created outside Selenium Grid, marking slot ${slot.id.id} busy`
      );
    }

    const start = new Date().toISOString();
    slot.lastStarted = start;
    this.#sessions.set(sessionId, {
      slot,
      requested,
      hooks: !!fromGrid,
      state: fromGrid ? 'starting' : 'running',
      uploads: undefined,
      lost: undefined,
    });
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

  /** A deleteSession for this session has started. */
  onSessionClosing(sessionId: string): void {
    const tracked = this.#sessions.get(sessionId);
    if (tracked?.state === 'running') {
      tracked.state = 'quitting';
    }
  }

  onSessionClosed(
    sessionId: string,
    reason: SessionClosedReason,
    outcome: TestOutcome,
    error?: Error
  ): void {
    const tracked = this.#sessions.get(sessionId);
    if (!tracked) {
      return;
    }

    this.#releaseUploads(tracked);
    if (tracked.state === 'starting' && tracked.hooks) {
      this.#lose(sessionId, tracked, reason, error);
    } else if (tracked.slot) {
      void this.#endTest(sessionId, reason, outcome, error);
    } else {
      this.#sessions.delete(sessionId);
      this.#health?.notify();
      this.#completeDrainIfIdle();
    }
  }

  async shutdown(): Promise<void> {
    if (this.#stopping) {
      return;
    }

    this.#stopping = true;
    this.#health?.stop();
    clearInterval(this.#heartbeat);
    clearInterval(this.#registration);
    this.#drain();

    // Appium tears sessions down after the event bus is closed.
    for (const [id, tracked] of this.#sessions) {
      if (tracked.slot) {
        this.#close(id, tracked, 'NODE_REMOVED');
      }
    }

    this.#publish('node-drain-complete', this.#status.nodeId);
    await this.#publisher.close();
  }

  #close(id: string, tracked: Tracked, reason: SessionClosedReason): void {
    this.#sessions.delete(id);
    this.#releaseUploads(tracked);
    const slot = tracked.slot;
    const session = slot?.session;
    if (!slot || !session) {
      return;
    }

    slot.session = null;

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

  #releaseUploads(tracked: Tracked): void {
    const uploads = tracked.uploads;
    if (uploads) {
      tracked.uploads = undefined;
      void rm(uploads, { recursive: true, force: true }).catch(() => {});
    }
  }

  #addRoutes(router: IRouter): void {
    const basePath = this.#options.basePath;
    const route = (path: string) => `${basePath}/se/grid/node${path}`;

    router.get(`${basePath}/status`, (req: Request, _: Response, next: () => void) => {
      if (/^selenium\//i.test(req.get('user-agent') ?? '')) {
        this.#contactedByGrid = true;
        this.#knownToGrid = true;
      }
      next();
    });

    router.get(route('/status'), (_: Request, res: Response) => {
      res.json(this.#status);
    });

    router.get(`${basePath}/readyz`, (_: Request, res: Response) => {
      // As Selenium's NodeServer: ready when the event bus is and a test can start.
      const ready = this.#publisher.ready && !this.#busy();
      res
        .status(ready ? 200 : 503)
        .type('text/plain')
        .send(ready ? 'Node has capacity available' : 'Node has no capacity available');
    });

    router.use(route(''), (req: Request, res: Response, next: () => void) => {
      // Digests have one length, so the comparison takes the same time for any header.
      if (crypto.timingSafeEqual(sha256(req.get(SECRET_HEADER) ?? ''), this.#secretDigest)) {
        next();
        return;
      }

      this.#log.warn(`Rejected ${req.method} ${req.originalUrl}: bad registration secret`);
      w3cError(res, 401, 'unknown error', `Unauthorized access attempted to ${req.originalUrl}`);
    });

    router.post(route('/session'), (req: Request, res: Response) => this.#newSession(req, res));

    router.get(route('/session/:sessionId'), (req: Request, res: Response) => {
      const id = String(req.params['sessionId']);
      const session = this.#sessions.get(id)?.slot?.session;
      if (session) {
        res.json({ value: session });
      } else {
        w3cError(res, 404, 'invalid session id', `Cannot find session with id: ${id}`);
      }
    });

    router.delete(route('/session/:sessionId'), async (req: Request, res: Response) => {
      const id = String(req.params['sessionId']);
      // As Appium answers, also while the session's afterTest hooks run: Appium has dropped it.
      if (!this.#appium?.sessionExists(id)) {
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
      res.json({ value: !!this.#sessions.get(String(req.params['sessionId']))?.slot });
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

    // Selenium Grid resends a retried request at once, to the same free slot, so wait
    // for a routine check rather than answer Retry.
    if (this.#health?.checking && !this.#health.down && !this.#busy()) {
      const gone = new AbortController();
      res.once('close', () => gone.abort());
      await this.#health.checked(gone.signal);
      if (gone.signal.aborted) {
        return;
      }
    }

    if (this.#status.availability !== 'UP' || !this.#appium) {
      fail(RETRY_EXCEPTION, 'The node is not ready to accept new sessions.');
      return;
    }

    if (this.#health?.out) {
      const why = this.#health.down ? 'The node is out of Selenium Grid' : 'The device is busy';
      fail(RETRY_EXCEPTION, `${why}: ${this.#health.reason}`);
      return;
    }

    if (this.#busy()) {
      fail(RETRY_EXCEPTION, 'The device is busy.');
      return;
    }

    // As Selenium's node: se:remoteUrl is where the client reached Selenium Grid, maybe with its
    // credentials, and goes no further.
    const { 'se:remoteUrl': _, ...capabilities }: Capabilities = req.body.desiredCapabilities;
    const slot = matchingSlot(this.#status.slots, capabilities);
    if (!slot) {
      // Selenium Grid matches as the node does, so not for a request it sent. As Selenium
      // Grid's LocalNode does: Retry.
      fail(RETRY_EXCEPTION, 'No slot matched the requested capabilities.');
      return;
    }

    const starting: Starting = { slot, requested: capabilities };
    this.#starting = starting;

    // Selenium Grid gives up after its session timeout and closes the connection.
    const gridGaveUp = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) {
        gridGaveUp.abort(new Error('Selenium Grid stopped waiting for the node'));
      }
    });

    let sessionId: string | undefined;
    let sessionCapabilities: Capabilities | undefined;
    try {
      // Throws for capabilities that Appium rejects, e.g. a standard one inside appium:options.
      const request = this.#requestFor(slot, capabilities);
      starting.request = request;
      const create = async () => {
        const created = (await this.#execute('createSession', request)) as [string, Capabilities];
        // A plugin after this one that answers createSession itself, e.g. relaxed-caps, keeps
        // GridPlugin.createSession from seeing it.
        if (!this.#sessions.has(created[0])) {
          this.onSessionCreated(created[0], request, created[1]);
        }
        return created;
      };

      if (this.#health) {
        const result = await this.#health.startTest(capabilities, gridGaveUp.signal, create);
        if ('retry' in result) {
          fail(RETRY_EXCEPTION, result.retry);
          return;
        }

        if ('notCreated' in result) {
          fail(NOT_CREATED_EXCEPTION, result.notCreated);
          return;
        }

        [sessionId, sessionCapabilities] = result.session;
      } else {
        [sessionId, sessionCapabilities] = await create();
      }

      const ended = this.#ended(sessionId);
      if (this.#stopping && !gridGaveUp.signal.aborted && !ended) {
        // Appium deleted its sessions when the signal came; one created since outlives Appium.
        this.#log.warn(`Appium is stopping, deleting session ${sessionId} before the test starts`);
        await this.#notCreated(sessionId, capabilities, sessionCapabilities, new Error('Appium is stopping'));
        fail(RETRY_EXCEPTION, 'The node is shutting down.');
        return;
      }

      if (gridGaveUp.signal.aborted || ended) {
        if (ended) {
          this.#log.warn(
            `Session ${sessionId} ended before Selenium Grid got it: ${messageOf(ended)}`
          );
        } else {
          this.#log.warn(`Selenium Grid stopped waiting for session ${sessionId}, deleting it`);
        }
        await this.#notCreated(
          sessionId,
          capabilities,
          sessionCapabilities,
          ended ?? gridGaveUp.signal.reason
        );
        if (ended) {
          fail(NOT_CREATED_EXCEPTION, messageOf(ended));
        }
        return;
      }

      const tracked = this.#sessions.get(sessionId);
      // None when Appium stopped meanwhile: shutdown closed it.
      if (tracked) {
        tracked.state = 'running';
      }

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
      if (sessionId) {
        await this.#notCreated(sessionId, capabilities, sessionCapabilities ?? null, error);
      }
      fail(NOT_CREATED_EXCEPTION, messageOf(error));
    } finally {
      this.#starting = undefined;
      // Still starting: the session ended before Selenium Grid got it, and no deleteSession
      // hook frees its slot.
      const id = slot.session?.sessionId;
      const tracked = id === undefined ? undefined : this.#sessions.get(id);
      if (id !== undefined && tracked?.state === 'starting') {
        this.#updateAvailability(true);
        this.#close(id, tracked, tracked.lost?.reason ?? 'QUIT_COMMAND');
      }
      this.#updateAvailability();
      if (this.#statusPending) {
        this.#publishStatus();
      }
      this.#health?.notify();
      this.#completeDrainIfIdle();
    }
  }

  /** A createSession request for `slot`: the requested capabilities over the slot's own. */
  #requestFor(
    slot: Slot,
    capabilities: Capabilities
  ): { alwaysMatch: Capabilities; firstMatch: Capabilities[] } {
    return {
      alwaysMatch: withSlotCapabilities(this.#slotCapabilities.get(slot.id.id)!, capabilities),
      firstMatch: [{}],
    };
  }

  /** Deletes a test's session that the client never got; with health, runs afterTest hooks. */
  async #notCreated(
    sessionId: string,
    requested: Capabilities,
    capabilities: Capabilities | null,
    error: unknown
  ): Promise<void> {
    await this.#discard(sessionId);
    await this.#health?.notCreated({ id: sessionId, requested, capabilities, error });
  }

  /**
   * A session that ended before Selenium Grid got it: its start fails as any failed start does.
   */
  #lose(id: string, tracked: Tracked, reason: SessionClosedReason, error?: Error): void {
    tracked.lost ??= {
      reason,
      error: error ?? new Error(`Session ${id} ended before the test started`),
    };
  }

  /** Why the Selenium Grid session being started ended, if it did. */
  #ended(sessionId: string): Error | undefined {
    const tracked = this.#sessions.get(sessionId);
    return tracked?.state === 'starting' ? tracked.lost?.error : undefined;
  }

  /** Deletes a session that the client never got, without afterTest hooks or a check. */
  async #discard(sessionId: string): Promise<void> {
    const tracked = this.#sessions.get(sessionId);
    if (tracked) {
      tracked.hooks = false;
    }

    try {
      await this.#execute('deleteSession', sessionId);
    } catch {}
  }

  async #execute(command: string, ...args: unknown[]): Promise<unknown> {
    if (!this.#appium) {
      throw new Error('Appium is not ready yet');
    }

    const forward = this.#forwarded(command, args);
    const result = forward
      ? await this.#appium.executeCommand('proxyCommand', ...forward)
      : await this.#appium.executeCommand(command, ...args);
    if (isProtocolResponseEnvelope(result)) {
      const envelope = result as { value?: unknown; error?: unknown };
      if (envelope.error) {
        throw envelope.error;
      }

      return envelope.value;
    }

    return result;
  }

  /**
   * The proxyCommand arguments for a command that Appium's HTTP layer would forward to the
   * driver's own server, e.g. most commands of the chromium driver, which has no method for them.
   */
  #forwarded(command: string, args: unknown[]): [string, string, unknown, string] | undefined {
    const route = ROUTES.get(command);
    const names = route?.path.match(/:\w+/g) ?? [];
    if (!route || command === DELETE_SESSION_COMMAND || args.length < names.length) {
      return undefined;
    }

    // As Appium passes them: the body's parameters, then the URL's in reverse, the session id last.
    const values = args.slice(args.length - names.length).reverse();
    const sessionId = String(values[0]);
    if (!this.#appium!.proxyActive(sessionId)) {
      return undefined;
    }

    const url = names.reduce((it, name, i) => it.replace(name, String(values[i])), route.path);
    const params = route.params.slice(0, args.length - names.length);
    // Like the JSON a client sends: an argument left out is no key, which e.g. the timeouts command needs.
    const body =
      route.method === 'POST'
        ? Object.fromEntries(params.flatMap((it, i) => (args[i] === undefined ? [] : [[it, args[i]]])))
        : undefined;
    return this.#appium!.proxyRouteIsAvoided(sessionId, route.method, url, body)
      ? undefined
      : [url, route.method, body, sessionId];
  }

  /** Runs afterTest hooks and, for a lost test, the check, before the slot is freed. */
  async #endTest(
    id: string,
    reason: SessionClosedReason,
    outcome: TestOutcome,
    error?: Error
  ): Promise<void> {
    const tracked = this.#sessions.get(id);
    const session = tracked?.slot?.session;
    if (!tracked || !session || tracked.state === 'closing') {
      return;
    }

    if (this.#health && tracked.hooks) {
      tracked.state = 'closing';
      // E.g. the session that replaced it with --session-override, which the node records after.
      const othersRunning = () => [...this.#sessions.keys()].some((it) => it !== id);
      await this.#health.endTest(
        {
          id,
          requested: tracked.requested,
          capabilities: session.capabilities,
          outcome,
          ...(error ? { error } : {}),
        },
        othersRunning
      );
    }

    if (this.#sessions.get(id) !== tracked) {
      this.#health?.notify();
      return;
    }

    // Out before Selenium Grid frees the slot, so it can't send the next test meanwhile.
    this.#updateAvailability(true);
    this.#close(id, tracked, reason);
    this.#updateAvailability();
    this.#health?.notify();
    this.#completeDrainIfIdle();
  }

  /**
   * DOWN while the health module keeps the node out (see NodeHealth.down); never
   * while a test runs, since Selenium Grid drops the routes of a node it removes.
   */
  #updateAvailability(ending = false): void {
    const current = this.#status.availability;
    if (current === 'DRAINING' || this.#stopping || this.#starting) {
      return;
    }

    if (!ending && this.#status.slots.some((it) => it.session)) {
      return;
    }

    const next = this.#health?.down ? 'DOWN' : 'UP';
    if (next === current) {
      return;
    }

    this.#status.availability = next;
    if (next === 'DOWN') {
      // The reasons themselves were logged when they came up.
      this.#log.info(`Out of Selenium Grid: ${this.#health?.reason}`);
      this.#publishStatus();
      return;
    }

    this.#log.info(this.#joined ? 'Back in Selenium Grid' : 'Joining Selenium Grid');
    this.#joined = true;
    // A node-status can't lift DOWN in Selenium Grid's model; a heartbeat can, and it
    // registers the node again if Selenium Grid has removed it.
    this.#publish('node-heartbeat', this.#status);
    if (this.#registrationDeferred) {
      this.#registrationDeferred = false;
      this.#register();
    }
  }

  #createHealth(): NodeHealth {
    return new NodeHealth({
      log: this.#log,
      sessionTimeout: this.#options.sessionTimeout,
      defaultCapabilities: this.#options.defaultCapabilities,
      requestFor: (capabilities) => {
        const slot = matchingSlot(this.#status.slots, capabilities);
        if (!slot) {
          throw new Error('No slot of this node matches these capabilities');
        }

        return this.#requestFor(slot, capabilities);
      },
      execute: (command, ...args) => this.#execute(command, ...args),
      ended: (sessionId) => this.#ended(sessionId),
      discard: (sessionId) => this.#discard(sessionId),
      busy: () => this.#busy(),
      stopping: () => this.#stopping,
      update: () => {
        this.#updateAvailability();
        this.#completeDrainIfIdle();
      },
    });
  }

  /** Appium hands plugins its driver with a request, so ask Appium for its status. */
  async #waitForAppium(): Promise<void> {
    const url = `${this.#options.localUri}/status`;
    const since = Date.now();
    let warned = false;
    while (!this.#appium && !this.#stopping) {
      await requestStatus(url);
      if (!this.#appium && !warned && Date.now() - since > 30_000) {
        warned = true;
        this.#log.warn(`Still waiting to reach Appium at ${url} to start the health module`);
      }
      if (!this.#appium) {
        await new Promise((resolve) => setTimeout(resolve, 1_000).unref());
      }
    }
  }

  /** A test is starting, running or ending on the node. */
  #busy(): boolean {
    return (
      !!this.#starting ||
      [...this.#sessions.values()].some((it) => !it.slot) ||
      this.#status.slots.some((it) => it.session)
    );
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
      this.#health?.checking ||
      this.#busy()
    ) {
      return;
    }

    this.#log.info('Drain complete, stopping Appium');
    // Not process.kill: on Windows it ends the process without running the handlers.
    setImmediate(() => process.emit('SIGTERM', 'SIGTERM'));
  }

  #rewriteWebSocketUrl(sessionId: string, capabilities: Capabilities): void {
    const gridUrl = this.#options.gridUrl;
    if (!gridUrl || typeof capabilities['webSocketUrl'] !== 'string') {
      return;
    }

    const url = new URL(gridUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = `${subPath(url)}/session/${sessionId}/se/bidi`;
    capabilities['webSocketUrl'] = url.toString();
  }

  /** As LocalNode: se:cdp through Selenium Grid for a browser that reports its DevTools address. */
  #addCdpUrl(sessionId: string, capabilities: Capabilities): void {
    const gridUrl = this.#options.gridUrl;
    if (!gridUrl || !debuggerAddress(capabilities)) {
      return;
    }

    const url = new URL(gridUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = `${subPath(url)}/session/${sessionId}/se/cdp`;
    capabilities['se:cdp'] = url.toString();
    // As Selenium's browser nodes; clients pick their CDP version by it.
    capabilities['se:cdpVersion'] ??= capabilities['browserVersion'];
  }

  /**
   * Serves `/session/{id}/se/cdp` as Selenium's ProxyNodeWebsockets: the browser's own DevTools
   * socket, from its `/json/version`, which only this host can reach.
   */
  #addCdpProxy(server: AppiumServer): void {
    const basePath = this.#options.basePath;
    const proxy = {
      handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const pathname = new URL(req.url ?? '', 'http://localhost').pathname;
        const sessionId = /\/session\/([^/]+)\/se\/cdp$/.exec(pathname)?.[1];
        const session = sessionId ? this.#sessions.get(sessionId)?.slot?.session : undefined;
        const address = session && debuggerAddress(session.capabilities);
        if (!address) {
          socket.destroy();
          return;
        }

        fetch(`http://${address}/json/version`)
          .then((res) => res.json() as Promise<{ webSocketDebuggerUrl: string }>)
          .then(({ webSocketDebuggerUrl }) => {
            const target = new URL(webSocketDebuggerUrl);
            const upstream = net.connect(Number(target.port), target.hostname, () => {
              // The client's handshake, to the browser's path; the browser refuses an Origin.
              const headers = Object.entries(req.headers)
                .filter(([name]) => name !== 'host' && name !== 'origin')
                .map(([name, value]) => `${name}: ${String(value)}`);
              upstream.write(
                [`GET ${target.pathname} HTTP/1.1`, `host: ${target.host}`, ...headers, '', ''].join('\r\n')
              );
              upstream.write(head);
              socket.pipe(upstream).pipe(socket);
            });
            upstream.once('error', () => socket.destroy());
            socket.once('error', () => upstream.destroy());
          })
          .catch(() => socket.destroy());
      },
    };

    for (const prefix of new Set(['', subPath(new URL(this.#options.gridUrl!))])) {
      void server.addWebSocketHandler(`${basePath}${prefix}/session/:sessionId/se/cdp`, proxy as never);
    }
  }

  /** Serves `/session/{id}/se/bidi` with Appium's own `/bidi/{id}` handler. */
  #addBiDiProxy(server: AppiumServer): void {
    const basePath = this.#options.basePath;
    const proxy = {
      handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        // Appium registers its BiDi handler before it takes connections.
        const target = server.webSocketsMapping[`${basePath}/bidi/:sessionId`]!;
        const pathname = new URL(req.url ?? '', 'http://localhost').pathname;
        const sessionId = /\/session\/([^/]+)\/se\/bidi$/.exec(pathname)?.[1];

        if (!sessionId || !this.#sessions.get(sessionId)?.slot) {
          socket.destroy();
          return;
        }

        req.url = `${basePath}/bidi/${sessionId}`;
        target.handleUpgrade(req, socket, head, (ws) => {
          target.emit('connection', ws, req);
        });
      },
    };

    // Selenium Grid's router forwards the path the client used, with the Grid's sub-path.
    for (const prefix of new Set(['', subPath(new URL(this.#options.gridUrl!))])) {
      const route = `${basePath}${prefix}/session/:sessionId/se/bidi`;
      void server.addWebSocketHandler(route, proxy as never);
    }
  }

  /**
   * Selenium Grid reads `/status` once it accepts the node, so announce until then, for at
   * most REGISTER_PERIOD.
   */
  #register(): void {
    this.#log.info(`Registering ${this.#options.externalUri} with ${this.#options.eventBus}`);
    this.#contactedByGrid = false;
    clearInterval(this.#registration);

    const startedAt = Date.now();
    let warned = false;
    const announce = () => {
      if (this.#contactedByGrid || this.#stopping || Date.now() - startedAt >= REGISTER_PERIOD) {
        clearInterval(this.#registration);
        return;
      }

      this.#publishStatus();
      if (!warned && !this.#knownToGrid && Date.now() - startedAt >= 30_000) {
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
    this.#statusPending = !!this.#starting;
    if (!this.#statusPending) {
      this.#publish('node-status', this.#status);
    }
  }

  #publish(event: string, data: unknown): void {
    this.#publisher.publish([event, this.#secretFrame, crypto.randomUUID(), JSON.stringify(data)]);
  }
}

/** The Selenium Grid URL's path, e.g. its --sub-path, without a trailing slash. */
function subPath(gridUrl: URL): string {
  return gridUrl.pathname.replace(/\/$/, '');
}

/** The browser's DevTools address on this host, which Selenium's node reads the same way. */
function debuggerAddress(capabilities: Capabilities): string | undefined {
  const options = (capabilities['goog:chromeOptions'] ?? capabilities['ms:edgeOptions']) as
    | { debuggerAddress?: unknown }
    | undefined;
  return typeof options?.debuggerAddress === 'string' ? options.debuggerAddress : undefined;
}

function sha256(text: string): Buffer {
  return crypto.createHash('sha256').update(text).digest();
}

function w3cError(res: Response, status: number, error: string, message: string): void {
  res.status(status).json({ value: { error, message, stacktrace: '' } });
}

/**
 * Asks Appium's own /status, so the plugin sees Appium; the answer doesn't matter. Appium
 * may serve HTTPS with a certificate that doesn't name its local address.
 */
function requestStatus(url: string): Promise<void> {
  return new Promise((resolve) => {
    const get = url.startsWith('https:') ? https.get : http.get;
    const req = get(url, { rejectUnauthorized: false, timeout: 5_000 }, (res) => {
      res.resume();
      // 'close' also comes when the answer is cut off, without 'end'.
      res.once('close', () => resolve());
    });
    req.once('timeout', () => req.destroy());
    req.once('error', () => resolve());
  });
}
