import type { AppiumServer, ServerArgs } from '@appium/types';
import { errors, isProtocolResponseEnvelope } from '@appium/base-driver';
import { BasePlugin } from '@appium/base-plugin';
import { net, util } from '@appium/support';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HealthSetup } from './health.js';
import { Node, type AppiumDriver, type SlotOptions, type W3CCapabilities } from './Node.js';
import type { Capabilities } from './types.js';

type AppiumStatus = { build?: { version?: string } };

type GridArgs = {
  hub?: string;
  externalUrl?: string;
  eventBus?: string;
  registrationSecret?: string;
  url?: string;
  stereotype?: Capabilities;
  slots?: Capabilities[];
  sessionTimeout?: number;
  health?: string;
  healthOptions?: Record<string, unknown>;
};

export class GridPlugin extends BasePlugin {
  /** Set by updateServer, which Appium runs before the server listens. */
  static #node: Node;

  static override newMethodMap = {
    '/session/:sessionId/se/file': {
      POST: {
        command: 'uploadFile',
        payloadParams: { required: ['file'] },
        neverProxy: true,
      },
    },
    '/session/:sessionId/se/event': {
      POST: {
        command: 'fireSessionEvent',
        payloadParams: { required: ['eventType'], optional: ['payload'] },
        neverProxy: true,
      },
    },
  } as const;

  static async updateServer(_app: unknown, server: AppiumServer, args: ServerArgs): Promise<void> {
    const grid = gridArgs((args as { plugin?: { grid?: Record<string, unknown> } }).plugin?.grid);
    const hub = hubUrl(grid.hub ?? '127.0.0.1');
    const slots = slotOptions(grid);
    const appiumUrl = (host: string) =>
      `${server.isSecure() ? 'https' : 'http'}://${net.formatHostnameForUrl(host)}:${args.port}${
        server.basePath
      }`;
    // Appium listens on every address with 0.0.0.0 or ::.
    const anyAddress = ['0.0.0.0', '::'].includes(args.address);
    const externalUri =
      grid.externalUrl ?? appiumUrl(anyAddress ? nodeHost(hub.hostname) : args.address);
    const localHost = anyAddress ? '127.0.0.1' : args.address;
    const health = grid.health
      ? { setup: await loadHealth(grid.health), options: grid.healthOptions ?? {} }
      : undefined;

    GridPlugin.#node = new Node(server, {
      basePath: server.basePath,
      externalUri,
      localUri: appiumUrl(localHost),
      eventBus: grid.eventBus ?? `tcp://${hub.hostname}:4443`,
      registrationSecret: grid.registrationSecret ?? '',
      gridUrl: grid.url ?? (grid.hub && hub.href),
      slots,
      sessionTimeout: (grid.sessionTimeout ?? 300) * 1000,
      defaultCapabilities: (args.defaultCapabilities as Capabilities | undefined) ?? {},
      health,
    });
    await GridPlugin.#node.startHealth();
  }

  async getStatus(next: () => Promise<AppiumStatus>, driver: AppiumDriver) {
    const status = await next();
    GridPlugin.#node.attach(driver, status.build?.version);
    GridPlugin.#node.reconcile();
    const health = GridPlugin.#node.getHealth();
    return { ...status, node: GridPlugin.#node.getStatus(), ...(health ? { health } : {}) };
  }

  async createSession(
    next: () => Promise<unknown>,
    driver: AppiumDriver,
    capabilities: W3CCapabilities
  ) {
    GridPlugin.#node.attach(driver);
    const result = await next();

    // `--session-override` deletes older sessions without calling plugins.
    GridPlugin.#node.reconcile();

    const value = isProtocolResponseEnvelope(result) ? result.value : result;
    if (Array.isArray(value) && typeof value[0] === 'string') {
      GridPlugin.#node.onSessionCreated(value[0], capabilities, value[1] ?? {});
    }

    return result;
  }

  async uploadFile(
    _next: () => Promise<unknown>,
    _driver: unknown,
    file: string,
    sessionId: string
  ) {
    GridPlugin.#gridOnly(sessionId);
    return GridPlugin.#node.uploadFile(sessionId, file);
  }

  async fireSessionEvent(
    _next: () => Promise<unknown>,
    _driver: unknown,
    eventType: string,
    payload: unknown,
    sessionId: string
  ) {
    GridPlugin.#gridOnly(sessionId);
    return GridPlugin.#node.fireSessionEvent(sessionId, eventType, payload);
  }

  /** Appium alone doesn't know Selenium Grid's commands, so other sessions don't get them. */
  static #gridOnly(sessionId: string): void {
    if (!GridPlugin.#node.isGridSession(sessionId)) {
      throw new errors.UnknownCommandError();
    }
  }

  async deleteSession(next: () => Promise<unknown>, _driver: unknown, sessionId: string) {
    GridPlugin.#node.onSessionClosing(sessionId);
    try {
      return await next();
    } finally {
      GridPlugin.#node.onSessionClosed(sessionId, 'QUIT_COMMAND', 'quit');
    }
  }

  async onUnexpectedShutdown(driver: { sessionId?: string | null }, cause?: Error) {
    if (driver.sessionId) {
      const timeout = /new command timeout/i.test(cause?.message ?? '');
      GridPlugin.#node.onSessionClosed(
        driver.sessionId,
        timeout ? 'TIMEOUT' : 'QUIT_COMMAND',
        timeout ? 'timeout' : 'lost',
        cause
      );
    }
  }
}

/** Options come camelCased from the command line and kebab-cased from a config file. */
function gridArgs(raw: Record<string, unknown> = {}): GridArgs {
  const args = { ...raw };
  for (const [name, value] of Object.entries(raw)) {
    args[name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase())] ??= value;
  }

  return args as GridArgs;
}

/** Loads a health module from a file path. */
async function loadHealth(file: string): Promise<HealthSetup> {
  let module: { default?: unknown };
  try {
    module = (await import(pathToFileURL(path.resolve(file)).href)) as typeof module;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`The grid plugin could not load the health module ${file}: ${message}`);
  }

  if (typeof module.default !== 'function') {
    throw new Error(`The grid plugin's health module ${file} must export a function by default`);
  }

  return module.default as HealthSetup;
}

function hubUrl(hub: string): URL {
  if (/^[a-z][\w+.-]*:\/\//i.test(hub)) {
    return new URL(hub);
  }

  const host = net.formatHostnameForUrl(hub);
  const url = new URL(`http://${host}`);
  // `new URL` drops a scheme's default port, e.g. grid.local:80, so look at the text.
  if (!/^[^/]*:\d+(\/|$)/.test(host)) {
    url.port = '4444';
  }
  return url;
}

function slotOptions(grid: GridArgs): SlotOptions[] {
  if (grid.stereotype && grid.slots) {
    throw new Error('The grid plugin takes either a stereotype or slots, not both');
  }

  if (!grid.stereotype && !grid.slots?.length) {
    throw new Error('The grid plugin needs a stereotype or slots');
  }

  const slots = grid.slots ?? [{ stereotype: grid.stereotype }];
  return slots.map((slot, index) => {
    const where = grid.slots ? `slot ${index + 1}` : 'stereotype';
    const { stereotype, capabilities = {}, ...rest } = slot;
    const unknown = Object.keys(rest).map((it) => `"${it}"`);
    if (unknown.length) {
      throw new Error(
        `The grid plugin's ${where} takes only "stereotype" and "capabilities", not ${unknown.join(', ')}`
      );
    }

    if (!util.isPlainObject(stereotype) || !Object.keys(stereotype).length) {
      throw new Error(`The grid plugin's ${where} needs a stereotype with capabilities`);
    }

    return { stereotype, capabilities: capabilities as Capabilities };
  });
}

/** The address Selenium Grid reaches Appium at when Appium listens on every address. */
function nodeHost(hubHost: string): string {
  const localHub = ['localhost', '127.0.0.1', '[::1]'].includes(hubHost);
  const external = Object.values(os.networkInterfaces())
    .flat()
    .find((it) => it?.family === 'IPv4' && !it.internal)?.address;

  return localHub || !external ? '127.0.0.1' : external;
}
