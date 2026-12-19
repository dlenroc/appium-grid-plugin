export type Capabilities = Record<string, unknown>;

/**
 * The default export of the module given to `--plugin-grid-health`. Runs once when Appium
 * starts; a throw stops Appium.
 *
 * @param options `--plugin-grid-health-options`, or `{}`.
 * @example
 * ```ts
 * import type { HealthSetup } from '@dlenroc/appium-grid-plugin/health';
 *
 * export default ((node) => {
 *   node.check(({ withSession }) => withSession({}, () => {}));
 * }) satisfies HealthSetup;
 * ```
 */
export type HealthSetup = (node: Node, options: Record<string, unknown>) => void | Promise<void>;

/**
 * This Appium server as a Selenium Grid node. It takes tests while no problem is open and
 * the last check passed.
 */
export interface Node {
  /** Appium's `--default-capabilities`. */
  readonly capabilities: Readonly<Capabilities>;
  /** Aborts when Appium stops. */
  readonly signal: AbortSignal;
  readonly log: Logger;

  /**
   * Sets the device check: return if the device can take a test, throw if not.
   *
   * It never runs during a test; a test waits for it. It runs:
   * - before the node first joins Selenium Grid;
   * - when the last problem closes;
   * - while no problem is open:
   *   - after a test fails to start: if it passes, the client gets the error; if it
   *     fails, Selenium Grid tries another node;
   *   - after a test ends with `outcome: 'lost'`;
   *   - 30 s after it fails;
   *   - `every` ms after it passes, or once the test running then ends.
   *
   * @throws If `every` isn't a positive number.
   * @example
   * ```ts
   * node.check(({ withSession }) => withSession({}, () => {}), { every: 3_600_000 });
   * ```
   */
  check(fn: (context: Context) => void | Promise<void>, options?: { every?: number }): void;

  /**
   * Opens the named problem, or changes its reason. While a problem is open the node runs
   * no check and takes no new test; a running test goes on.
   *
   * @param repair Runs once no test or check runs, unless the problem closes first or
   * another repair of it waits or runs. It doesn't close the problem. A throw is logged.
   * @throws If `name` is `"check"`.
   * @example
   * ```ts
   * node.fail('battery', 'below 20%', async ({ signal }) => {
   *   await charge(signal);
   *   node.pass('battery');
   * });
   * ```
   */
  fail(name: string, reason: string, repair?: (context: Context) => void | Promise<void>): void;

  /**
   * Closes the named problem, if open. When none is left, the check runs and the node
   * takes tests again if it passes.
   *
   * @throws If `name` is `"check"`.
   */
  pass(name: string): void;

  /**
   * Adds a hook that runs before each test from Selenium Grid. The test's session starts
   * when a hook calls `test.createSession()`, or after the last hook. A throw fails the
   * start and deletes the session; the check then runs.
   *
   * @example
   * ```ts
   * node.beforeTest(async (test) => {
   *   const session = await test.createSession();
   *   await session.execute('getPageSource');
   * });
   * ```
   */
  beforeTest(hook: (test: TestStart) => void | Promise<void>): void;

  /**
   * Adds a hook that runs once after each test from Selenium Grid that began to start,
   * also when the start failed, but not once Appium stops. The node takes no test until
   * it returns. A throw is logged.
   */
  afterTest(hook: (test: TestEnd) => void | Promise<void>): void;
}

/**
 * What the check, the hooks and a repair get. The check and each hook get
 * `--plugin-grid-session-timeout` (300 s by default), all beforeTest hooks one together;
 * then `signal` aborts and the node stops waiting, but code that ignores `signal` runs on.
 */
export interface Context {
  /**
   * Aborts when Appium stops, when the time is up, in beforeTest when Selenium Grid stops
   * waiting, and in a repair when its problem closes. In the check and the hooks, an abort
   * counts as a throw.
   */
  readonly signal: AbortSignal;
  /**
   * Starts a session that Selenium Grid never sees, as a test with `capabilities` would,
   * runs `fn` with it, and deletes it when `fn` ends or `signal` aborts.
   *
   * @throws If `signal` aborted, no slot matches `capabilities`, the session fails to
   * start, or `fn` throws.
   */
  withSession<T>(capabilities: Capabilities, fn: (session: Session) => T | Promise<T>): Promise<T>;
}

export interface TestStart extends Context {
  /** The capabilities the test asked for. */
  readonly requested: Readonly<Capabilities>;
  /**
   * Starts the test's session; later calls return the same one. The client gets it after
   * the last hook.
   */
  createSession(): Promise<Session>;
}

export interface TestEnd extends Context {
  /** Null if the session never started. */
  readonly id: string | null;
  /** The capabilities the test asked for. */
  readonly requested: Readonly<Capabilities>;
  /** What the driver returned; null if the session never started. */
  readonly capabilities: Readonly<Capabilities> | null;
  /**
   * - `quit`: the session was deleted;
   * - `timeout`: `appium:newCommandTimeout` ended it;
   * - `lost`: it ended without a delete, e.g. the driver crashed;
   * - `not-created`: the client never got it.
   */
  readonly outcome: 'quit' | 'timeout' | 'lost' | 'not-created';
  /** Why it ended, if not by a delete. */
  readonly error?: Error;
}

export interface Session {
  readonly id: string;
  /** What the driver returned. */
  readonly capabilities: Readonly<Capabilities>;
  /**
   * Runs a driver command by its method name, with its arguments but not the session id, as Appium
   * runs a client's request: commands that a driver such as Chromium passes on go to its own server.
   *
   * @throws The driver's error.
   * @example
   * ```ts
   * await session.execute('findElement', 'id', 'login');
   * ```
   */
  execute(command: string, ...args: unknown[]): Promise<unknown>;
}

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
