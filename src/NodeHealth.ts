import type { AppiumLogger } from '@appium/types';
import { logger } from '@appium/support';
import { AsyncResource } from 'node:async_hooks';
import { inspect } from 'node:util';
import type * as Health from './health.js';
import type { Capabilities } from './types.js';

/** While the check fails, it runs again this often. */
const RECHECK = 30_000;

/** The longest delay a Node.js timer takes, about 24.8 days; it runs a longer one after 1 ms. */
const MAX_TIMER = 2 ** 31 - 1;

/** The latest time a Date holds. */
const MAX_DATE = 8.64e15;

/** What the health module needs from the node that serves Selenium Grid. */
export interface HealthHost {
  readonly log: AppiumLogger;
  readonly sessionTimeout: number;
  readonly defaultCapabilities: Capabilities;
  /** The createSession request a Selenium Grid test with these capabilities would make. */
  requestFor(capabilities: Capabilities): { alwaysMatch: Capabilities; firstMatch: Capabilities[] };
  execute(command: string, ...args: unknown[]): Promise<unknown>;
  /** Why a test's session ended before the test started, if it did. */
  ended(sessionId: string): Error | undefined;
  /** Deletes a session that never reached the client, without afterTest hooks. */
  discard(sessionId: string): Promise<void>;
  /** A test is starting, running or ending on the node. */
  busy(): boolean;
  stopping(): boolean;
  /** Called when the node may have to go in or out of Selenium Grid. */
  update(): void;
}

export type HealthStatus = {
  state: 'starting' | 'free' | 'test' | 'checking' | 'out';
  problems: Record<string, string>;
  nextCheck?: string;
};

/** What the node answers Selenium Grid for a new session. */
export type StartResult =
  { session: [string, Capabilities] } | { retry: string } | { notCreated: string };

type TestEnd = Omit<Health.TestEnd, keyof Health.Context>;

/**
 * Runs a health module's device check and hooks, and decides when the node is out of
 * Selenium Grid and who is at fault for a failed start.
 */
export class NodeHealth {
  readonly #host: HealthHost;
  readonly #log: AppiumLogger;
  readonly #abort = new AbortController();
  /** Timers run here, not in the request that set them, so their log lines get no session prefix. */
  readonly #scope = new AsyncResource('GridNodeHealth');
  readonly #beforeTest: ((test: Health.TestStart) => void | Promise<void>)[] = [];
  readonly #afterTest: ((test: Health.TestEnd) => void | Promise<void>)[] = [];
  /** Requests of the module's own sessions, which Selenium Grid never sees. */
  readonly #ownRequests = new WeakSet<object>();
  /** Open problems: the reason, and what aborts the signal of their repair. */
  readonly #problems = new Map<string, { reason: string; open: AbortController }>();
  /** Problems whose repair waits or runs. */
  readonly #repairing = new WeakSet<AbortController>();
  #check: ((context: Health.Context) => void | Promise<void>) | undefined;
  #every: number | undefined;
  #started = false;
  #checking = false;
  #waiters: (() => void)[] = [];
  /** The check waiting for the node to be idle, if any. */
  #queued: Promise<void> | undefined;
  /** Deletions of the module's sessions still under way; the check waits for them. */
  readonly #deleting = new Set<Promise<void>>();
  /** Why the last check failed; the node is out until one passes. */
  #failure: string | undefined;
  /** Checks under way because the last problem closed; the node rejoins only once one passes. */
  #rejoining = 0;
  #timer: NodeJS.Timeout | undefined;
  #nextCheckAt = 0;

  constructor(host: HealthHost) {
    this.#host = host;
    this.#log = host.log;
  }

  /** The node refuses new tests: it is down, or the check is running. */
  get out(): boolean {
    return this.down || this.#checking;
  }

  /**
   * Selenium Grid should see the node as DOWN: it has no passed check since it
   * started, since its last failed check or since its last problem closed, or a
   * problem is open. A check that runs while the node is in keeps it UP; tests
   * sent meanwhile wait for it.
   */
  get down(): boolean {
    return (
      !this.#started ||
      this.#failure !== undefined ||
      this.#problems.size > 0 ||
      this.#rejoining > 0
    );
  }

  /** Why the node is out. */
  get reason(): string {
    if (this.#problems.size) {
      return [...this.#problems].map(([name, { reason }]) => `${name}: ${reason}`).join('; ');
    }

    if (this.#failure !== undefined) {
      return `the device check failed: ${this.#failure}`;
    }

    if (!this.#started) {
      return 'waiting for the first device check';
    }

    return this.#checking ? 'the device check is running' : 'waiting to run the device check';
  }

  /** The check is running, so the device is in use. */
  get checking(): boolean {
    return this.#checking;
  }

  /** Resolves when no check runs, or when `signal` aborts. */
  async checked(signal: AbortSignal): Promise<void> {
    while (this.#checking && !signal.aborted && !this.#host.stopping()) {
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  }

  /** Whether a createSession request is one of the module's own sessions. */
  owns(request: object): boolean {
    return this.#ownRequests.has(request);
  }

  getStatus(): HealthStatus {
    const state = !this.#started
      ? 'starting'
      : this.#checking
        ? 'checking'
        : this.#host.busy()
          ? 'test'
          : this.down
            ? 'out'
            : 'free';
    const problems: Record<string, string> = {};
    this.#problems.forEach(({ reason }, name) => (problems[name] = reason));
    if (this.#failure !== undefined) {
      problems['check'] = this.#failure;
    }

    const next = this.#timer ? { nextCheck: new Date(this.#nextCheckAt).toISOString() } : {};
    return { state, problems, ...next };
  }

  /** Runs the module; a throw stops Appium from starting. */
  async setup(setup: Health.HealthSetup, options: Record<string, unknown>): Promise<void> {
    await setup(this.#api(), options);
  }

  /** Runs the first device check and lets the node join. Call once Appium is ready. */
  async start(): Promise<void> {
    if (this.#check) {
      this.#log.info('Checking the device before joining Selenium Grid');
      await this.#checkWhenIdle();
    }

    this.#started = true;
    this.#host.update();
  }

  stop(): void {
    this.#abort.abort();
    this.#problems.forEach(({ open }) => open.abort(this.#abort.signal.reason));
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.notify();
  }

  /** Wakes waits for the node; call when a test starts or ends. */
  notify(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    waiters.forEach((resolve) => resolve());
  }

  /**
   * Runs beforeTest hooks and creates the test's session. On a failed start the check
   * decides who is at fault: the request (the client gets the error) or the device
   * (Selenium Grid tries another node). `signal` aborts when Selenium Grid stops waiting.
   */
  async startTest(
    requested: Capabilities,
    signal: AbortSignal,
    create: () => Promise<[string, Capabilities]>
  ): Promise<StartResult> {
    let session: Health.Session | undefined;
    let creating: Promise<Health.Session> | undefined;
    let createSignal = signal;
    const createSession = () =>
      (creating ??= (async () => {
        createSignal.throwIfAborted();
        const [id, capabilities] = await create();
        return (session = this.#session(id, capabilities));
      })());

    try {
      await this.#limited('beforeTest', signal, async (limit) => {
        createSignal = limit;
        const test: Health.TestStart = { requested, createSession, ...this.#context(limit) };
        for (const hook of this.#beforeTest) {
          // After a time-out or an abort the start has failed: the next hooks don't run.
          limit.throwIfAborted();
          await hook(test);
        }
      });
      createSignal = signal;
      const created = await createSession();
      // The session may have ended while beforeTest ran.
      const ended = this.#host.ended(created.id);
      if (ended) {
        throw ended;
      }

      return { session: [created.id, { ...created.capabilities }] };
    } catch (error) {
      // A session still being created when a hook failed must not be left behind.
      await creating?.catch(() => {});
      if (session) {
        await this.#host.discard(session.id);
      }

      await this.notCreated({
        id: session?.id ?? null,
        requested,
        capabilities: session?.capabilities ?? null,
        error,
      });

      const message = messageOf(error);
      if (signal.aborted) {
        this.#log.info(
          `Selenium Grid stopped waiting for this node before the test started: ${message}`
        );
        // The client is gone, but the failed start may still mean a broken device.
        if (this.#check && !this.#problems.size && !this.#host.stopping()) {
          await this.#scope.runInAsyncScope(() => this.#runCheck());
        }
        return { notCreated: message };
      }

      if (!this.#check) {
        this.#log.info(`The test failed to start, so the client gets the error: ${message}`);
        return { notCreated: message };
      }

      // A problem opened during the start has the device; a check would only disturb it.
      if (this.#problems.size) {
        this.#log.info(
          `The test failed to start (${message}) while the node is out, so another node will be tried`
        );
        return { retry: `The node is out of Selenium Grid: ${this.reason}` };
      }

      // In the module's scope: the check's session must not tag the test's log lines.
      if (!(await this.#scope.runInAsyncScope(() => this.#runCheck()))) {
        this.#log.info(
          `The test failed to start (${message}) and the device check failed, so another node will be tried`
        );
        const why = this.#failure ?? 'Appium is stopping';
        return { retry: `The device check failed, so another node will be tried: ${why}` };
      }

      this.#log.info(
        `The test failed to start and the device check passed, so the client gets the error: ${message}`
      );
      return { notCreated: message };
    }
  }

  /**
   * Runs afterTest hooks and, for a lost test, the check, while the slot is still busy; while
   * `othersRunning` (another session has the device) the check runs once the node is idle, and
   * the node stays out until it has.
   */
  async endTest(test: TestEnd, othersRunning: () => boolean = () => false): Promise<void> {
    await this.#runAfterTest(test);
    if (test.outcome === 'lost' && this.#check && !this.#problems.size && !this.#host.stopping()) {
      this.#log.info(`Session ${test.id} ended without a quit, so the device check runs`);
      if (othersRunning()) {
        this.#rejoining++;
        void this.#scope.runInAsyncScope(() =>
          this.#checkWhenIdle().finally(() => {
            this.#rejoining--;
            this.#host.update();
          })
        );
        return;
      }

      await this.#scope.runInAsyncScope(() => this.#runCheck());
    }
  }

  /** Runs afterTest hooks for a test whose client never got its session. */
  async notCreated(test: Omit<TestEnd, 'outcome' | 'error'> & { error: unknown }): Promise<void> {
    const { error, ...rest } = test;
    await this.#runAfterTest({
      ...rest,
      outcome: 'not-created',
      ...(error instanceof Error ? { error } : {}),
    });
  }

  async #runAfterTest(end: TestEnd): Promise<void> {
    for (const hook of this.#afterTest) {
      try {
        await this.#limited('afterTest', undefined, (signal) =>
          hook({ ...end, ...this.#context(signal) })
        );
      } catch (error) {
        // Appium is stopping: afterTest doesn't run.
        if (this.#abort.signal.aborted) {
          return;
        }

        const session = end.id ?? '(none)';
        this.#log.warn(
          `afterTest failed for session ${session} (${end.outcome}): ${messageOf(error)}`
        );
        this.#logStack(error);
      }
    }
  }

  /**
   * Runs `fn` until it returns or `signal` aborts, for at most --plugin-grid-session-timeout.
   * After a timeout `fn` may keep running; its signal tells it to stop and its sessions are deleted.
   */
  async #limited<T>(
    name: string,
    signal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => T | Promise<T>
  ): Promise<T> {
    const limit = this.#host.sessionTimeout;
    const stop = new AbortController();
    const unfollow = follow(stop, [this.#abort.signal, signal]);
    const timer = setTimeout(() => {
      stop.abort(new Error(`${name} did not finish within ${limit / 1000} s`));
    }, limit).unref();
    const all = stop.signal;
    let onAbort = () => {};
    try {
      all.throwIfAborted();
      return await Promise.race([
        Promise.resolve().then(() => fn(all)),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(all.reason);
          all.aborted ? onAbort() : all.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      unfollow();
      all.removeEventListener('abort', onAbort);
    }
  }

  /** Waits until no test or check runs, then runs the check. */
  #checkWhenIdle(): Promise<void> {
    // Callers that ask while a check waits share it: one check, not one each.
    return (this.#queued ??= (async () => {
      try {
        await this.#idle();
      } finally {
        this.#queued = undefined;
      }

      // A problem opened meanwhile has the device now; closing it runs the check.
      if (!this.#host.stopping() && !this.#problems.size) {
        await this.#runCheck();
      }
    })());
  }

  /** Resolves when no test or check runs on the node. */
  async #idle(): Promise<void> {
    while (!this.#host.stopping() && (this.#host.busy() || this.#checking)) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  /** Runs the device check. True when it passed. */
  async #runCheck(): Promise<boolean> {
    const check = this.#check;
    if (!check) {
      return true;
    }

    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#checking = true;
    this.#host.update();
    try {
      await this.#limited('the check', undefined, async (signal) => {
        await Promise.all(this.#deleting);
        // Given up while it waited: the check that runs now is a later one.
        signal.throwIfAborted();
        await check(this.#context(signal));
      });
      if (this.#failure !== undefined) {
        // At warn, like the failure, so the recovery shows at the same log level.
        this.#log.warn('Device check passed');
      }
      this.#failure = undefined;
      return true;
    } catch (error) {
      if (this.#abort.signal.aborted) {
        return false;
      }

      const reason = messageOf(error);
      // At warn when new, and after a problem closed, so that the node staying out shows.
      if (this.#failure !== reason || this.#rejoining) {
        this.#log.warn(`Device check failed: ${reason}`);
        this.#logStack(error);
      } else {
        this.#log.debug(`Device check failed again: ${reason}`);
      }
      this.#failure = reason;
      return false;
    } finally {
      this.#checking = false;
      this.#schedule();
      this.#host.update();
      this.notify();
    }
  }

  /**
   * Sets the next check: 30 s after a failure, `every` ms after a pass, none while a
   * problem is open, since closing the last one runs the check. A check that comes due
   * during a test runs once the node is idle.
   */
  #schedule(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const delay = this.#failure !== undefined ? RECHECK : this.#every;
    if (delay === undefined || this.#problems.size || this.#host.stopping()) {
      return;
    }

    this.#nextCheckAt = Date.now() + delay;
    this.#wait(delay);
  }

  /** Runs the check after `left` ms, in steps no timer exceeds. */
  #wait(left: number): void {
    const step = Math.min(left, MAX_TIMER);
    this.#timer = setTimeout(
      () =>
        this.#scope.runInAsyncScope(() => {
          if (left > step) {
            this.#wait(left - step);
            return;
          }

          this.#timer = undefined;
          void this.#checkWhenIdle();
        }),
      step
    ).unref();
  }

  #context(signal: AbortSignal): Health.Context {
    return {
      signal,
      withSession: (capabilities, fn) => this.#withSession(signal, capabilities, fn),
    };
  }

  #session(id: string, capabilities: Capabilities): Health.Session {
    return {
      id,
      capabilities,
      execute: (command, ...args) => this.#host.execute(command, ...args, id),
    };
  }

  /**
   * A session of the module's own, which Selenium Grid never sees, created as for a
   * Selenium Grid test with `capabilities`. Deleted when `fn` ends or `signal` aborts.
   */
  async #withSession<T>(
    signal: AbortSignal,
    capabilities: Capabilities,
    fn: (session: Health.Session) => T | Promise<T>
  ): Promise<T> {
    signal.throwIfAborted();
    const request = this.#host.requestFor(capabilities);
    this.#ownRequests.add(request);
    const created = this.#host.execute('createSession', request) as Promise<[string, Capabilities]>;

    let deleting: Promise<void> | undefined;
    // Also when `signal` aborts before the session exists: it is deleted once created, and
    // the next check waits for that instead of creating another session on a hung device.
    const remove = () => {
      if (!deleting) {
        const done = created.then(
          ([id]) =>
            this.#host.execute('deleteSession', id).then(
              () => {},
              (error: unknown) => {
                this.#log.warn(
                  `Could not delete the health module's session ${id}: ${messageOf(error)}`
                );
              }
            ),
          () => {}
        );
        this.#deleting.add(done);
        deleting = done.finally(() => this.#deleting.delete(done));
      }

      return deleting;
    };
    const onAbort = () => void remove();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const [id, sessionCapabilities] = await created;
      signal.throwIfAborted();
      return await fn(this.#session(id, sessionCapabilities));
    } finally {
      signal.removeEventListener('abort', onAbort);
      await remove();
    }
  }

  /** Runs a problem's repair once no test or check runs, unless the problem closed meanwhile. */
  async #repair(
    name: string,
    signal: AbortSignal,
    repair: (context: Health.Context) => void | Promise<void>
  ): Promise<void> {
    await this.#idle();
    if (signal.aborted) {
      return;
    }

    try {
      await repair(this.#context(signal));
    } catch (error) {
      this.#log.warn(`The repair of problem "${name}" failed: ${messageOf(error)}`);
      this.#logStack(error);
    }
  }

  #logStack(error: unknown): void {
    if (error instanceof Error && error.stack) {
      this.#log.debug(error.stack);
    }
  }

  /** The `node` a health module is given. */
  #api(): Health.Node {
    const problemName = (name: string) => {
      if (name === 'check') {
        throw new Error('The problem name "check" is used by the grid plugin itself');
      }
    };

    return {
      capabilities: this.#host.defaultCapabilities,
      signal: this.#abort.signal,
      log: logger.getLogger('Health'),
      check: (fn, options) => {
        const every = options?.every;
        // Also keeps the time of the next check a valid Date for /status.
        if (every !== undefined && !(every > 0 && Date.now() + every <= MAX_DATE)) {
          throw new Error(
            `node.check: every must be a positive number of milliseconds, not ${every}`
          );
        }

        this.#check = fn;
        this.#every = every;
      },
      fail: (name, reason, repair) => {
        problemName(name);
        let problem = this.#problems.get(name);
        if (problem?.reason !== reason) {
          problem = { reason, open: problem?.open ?? new AbortController() };
          if (this.#abort.signal.aborted) {
            problem.open.abort(this.#abort.signal.reason);
          }
          this.#problems.set(name, problem);
          this.#log.info(`Problem "${name}": ${reason}`);
          this.#schedule();
          this.#host.update();
        }

        const { open } = problem;
        if (repair && !this.#repairing.has(open)) {
          this.#repairing.add(open);
          void this.#scope
            .runInAsyncScope(() => this.#repair(name, open.signal, repair))
            .finally(() => this.#repairing.delete(open));
        }
      },
      pass: (name) => {
        problemName(name);
        const problem = this.#problems.get(name);
        if (!problem) {
          return;
        }

        this.#problems.delete(name);
        problem.open.abort(new Error(`Problem "${name}" was cleared`));

        this.#log.info(`Problem "${name}" cleared`);
        // Before start, only the first check runs, and it may have overlapped the problem.
        if (this.#problems.size === 0 && (this.#started || this.#checking) && this.#check) {
          this.#rejoining++;
          void this.#scope.runInAsyncScope(() =>
            this.#checkWhenIdle().finally(() => {
              this.#rejoining--;
              this.#host.update();
            })
          );
        }
        this.#host.update();
      },
      beforeTest: (hook) => {
        this.#beforeTest.push(hook);
      },
      afterTest: (hook) => {
        this.#afterTest.push(hook);
      },
    };
  }
}

/**
 * Aborts `target` when one of `sources` aborts, until the returned function is called. Not
 * AbortSignal.any(): Node.js keeps every signal made from a long-lived one, so the node's
 * own signal would hold one per test.
 */
function follow(target: AbortController, sources: (AbortSignal | undefined)[]): () => void {
  const removers: (() => void)[] = [];
  for (const source of sources) {
    if (!source) {
      continue;
    }

    if (source.aborted) {
      target.abort(source.reason);
      break;
    }

    const onAbort = () => target.abort(source.reason);
    source.addEventListener('abort', onAbort, { once: true });
    removers.push(() => source.removeEventListener('abort', onAbort));
  }

  return () => removers.forEach((remove) => remove());
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }

  return typeof error === 'string' && error
    ? error
    : `threw ${inspect(error, { breakLength: Infinity })}`;
}
