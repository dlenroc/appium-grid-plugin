/**
 * Types for a health module, loaded with `--plugin-grid-health <file>`.
 *
 * The module's default export runs once when Appium starts, with
 * `--plugin-grid-health-options` as `options`. It registers the device check and hooks on
 * the node it's given. When it throws, Appium doesn't start.
 *
 * The node is in Selenium Grid when no problem is open and the device check passed. It
 * rejoins only after the check passes: at startup, after a failed check, and when the
 * last problem closes.
 */

export type Capabilities = Record<string, unknown>;

/** The function a health module exports by default. */
export type HealthSetup = (node: Node, options: Record<string, unknown>) => void | Promise<void>;

export interface Node {
  /** Appium's --default-capabilities, e.g. appium:udid or appium:ip. */
  readonly capabilities: Readonly<Capabilities>;
  /** Aborted when Appium stops. */
  readonly signal: AbortSignal;
  /** Writes to Appium's log under the "Health" prefix. */
  readonly log: Logger;

  /**
   * Sets the device check: return when the device can take a test, throw when it can't.
   * Don't repair the device here: a check that repairs it and passes hides the fault.
   *
   * It runs while no test does; a test sent meanwhile waits for it. The node is DOWN in
   * Selenium Grid until a check passes after it starts, fails or has a problem; a node
   * whose first check fails isn't added to Selenium Grid until one passes. The check runs:
   * - before the node first joins Selenium Grid;
   * - after a test fails to start: when it passes the client gets the error, when it
   *   fails Selenium Grid tries another node;
   * - after a test is lost (the driver or device ended it);
   * - when the last open problem closes;
   * - every 30 s while it fails and no problem is open;
   * - every `every` ms (at most 2147483647, about 24.8 days) while the node is in Selenium
   *   Grid and free, if given.
   */
  check(fn: (context: Context) => void | Promise<void>, options?: { every?: number }): void;

  /**
   * Opens a named problem; the node is out of Selenium Grid while any is open. A running
   * test finishes first. The name "check" is taken by the device check. Resolves when no
   * test or check runs on the node, with a context for maintenance whose signal aborts
   * when the problem closes. Don't await it in the check or a hook, which would wait for
   * itself.
   */
  fail(name: string, reason: string): Promise<Context>;
  /** Closes a named problem. When none is left, the check runs and the node rejoins if it passes. */
  pass(name: string): void;

  /**
   * Runs before each test. The test's session is created once: when a hook calls
   * `test.createSession()`, or after the last hook. When a hook throws or the session
   * fails to start, the check decides who is at fault, as above.
   */
  beforeTest(hook: (test: TestStart) => void | Promise<void>): void;

  /**
   * Runs once after each test whose start began, whatever the outcome; the node takes no
   * test until it returns. A throw is logged and changes nothing; to keep the node out,
   * call `fail()`.
   *
   * No hook runs for a request that the node refuses before the start: the node is busy
   * or out, no slot matches, or Appium refuses the capabilities. When Appium stops during
   * a test, afterTest doesn't run; `node.signal` aborts.
   */
  afterTest(hook: (test: TestEnd) => void | Promise<void>): void;
}

/**
 * What the check, the hooks and `fail()` give. The check and the hooks stop after
 * --plugin-grid-session-timeout: their signal aborts and counts as a throw.
 */
export interface Context {
  /**
   * Aborted when Appium stops; in the check and the hooks also past the time limit, in
   * beforeTest when Selenium Grid stops waiting, and from `fail()` when the problem closes.
   */
  readonly signal: AbortSignal;
  /**
   * Starts an Appium session that Selenium Grid never sees, the way a Selenium Grid test
   * with these capabilities would start on this node, runs `fn` and deletes the session,
   * at the latest when `signal` aborts. Throws when no slot of this node matches them.
   */
  withSession<T>(capabilities: Capabilities, fn: (session: Session) => T | Promise<T>): Promise<T>;
}

export interface TestStart extends Context {
  /** What the test asked for, as Selenium Grid sent it, e.g. `appium:app`. */
  readonly requested: Readonly<Capabilities>;
  /** Creates the test's session now, so a hook can use it before the client gets it. */
  createSession(): Promise<Session>;
}

export interface TestEnd extends Context {
  /** The session's id; null when it was never created. */
  readonly id: string | null;
  /** What the test asked for, as Selenium Grid sent it, e.g. `appium:app`. */
  readonly requested: Readonly<Capabilities>;
  /** What the driver returned for the session, e.g. `app`; null when it was never created. */
  readonly capabilities: Readonly<Capabilities> | null;
  /**
   * quit: the client quit; timeout: idle too long; not-created: the client never got the
   * session; lost: the driver or device ended it.
   */
  readonly outcome: 'quit' | 'timeout' | 'not-created' | 'lost';
  readonly error?: Error;
}

export interface Session {
  readonly id: string;
  readonly capabilities: Readonly<Capabilities>;
  /** Runs a driver command by name, e.g. `execute('getPageSource')`. */
  execute(command: string, ...args: unknown[]): Promise<unknown>;
}

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
