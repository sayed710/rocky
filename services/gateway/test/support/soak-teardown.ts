/**
 * Bounded workload deadlines, native PG pool timeouts, query cancellation, and lossless
 * teardown reporting for the adjudication soak harness.
 *
 * Test-only: configures native `pg` `connectionTimeoutMillis` and startup `statement_timeout`
 * before any connection, bounds cleanup with a shared monotonic absolute deadline, and
 * preserves primary failures alongside unresolved resources without changing production APIs.
 */

import { performance } from 'node:perf_hooks';

export interface SoakTimeoutBudget {
  /** Active workload deadline (= `SOAK_TIMEOUT_MS`). */
  readonly workloadTimeoutMs: number;
  /** Shared absolute deadline budget for soak cleanup (gate, tasks, replicas, cancel pool). */
  readonly cleanupBudgetMs: number;
  readonly joinBudgetMs: number;
  readonly disposeBudgetMs: number;
  /** Explicit teardown budget handed to `withTestDatabase`. */
  readonly dbTeardownTimeoutMs: number;
  /** Looser `node:test` backstop so workload + bounded cleanup + forced DB drop can finish. */
  readonly nodeTestTimeoutMs: number;
  /** Conservative native PG startup `statement_timeout` (ms). */
  readonly statementTimeoutMs: number;
  /** Native `pg-pool` `connectionTimeoutMillis` (ms). */
  readonly connectTimeoutMs: number;
}

const FIXTURE_SETUP_WORST_CASE_MS = 60_000; // database.ts:539: 30s connect + 30s CREATE DATABASE
const RUNNER_BACKSTOP_CUSHION_MS = 2_000;

/**
 * Computes a clear workload deadline (`SOAK_TIMEOUT_MS`), a shared absolute soak cleanup
 * budget, an explicit `withTestDatabase` teardown budget, and a strictly looser Node test
 * backstop covering worst-case fixture setup, shared cleanup, `7t + 3000` DB teardown/FORCE,
 * and a positive runner cushion.
 */
export function computeSoakBudget(workloadTimeoutMs: number): SoakTimeoutBudget {
  const cleanupBudgetMs = Math.min(10_000, Math.max(2_000, Math.floor(workloadTimeoutMs * 0.2)));
  const joinBudgetMs = Math.max(500, Math.floor(cleanupBudgetMs * 0.45));
  const disposeBudgetMs = Math.max(500, Math.floor(cleanupBudgetMs * 0.45));
  const dbTeardownTimeoutMs = Math.min(10_000, Math.max(1_000, Math.floor(workloadTimeoutMs * 0.1)));
  // withTestDatabase: tearDown backstop (2t + 1000) + fallback forceDropAbandoned connect & query (2 * (2t + 1000)) + admin end (t) = 7t + 3000.
  const dbTeardownHeadroomMs = dbTeardownTimeoutMs * 7 + 3_000;
  const nodeTestTimeoutMs =
    Math.max(workloadTimeoutMs, FIXTURE_SETUP_WORST_CASE_MS) +
    cleanupBudgetMs +
    dbTeardownHeadroomMs +
    RUNNER_BACKSTOP_CUSHION_MS;
  const statementTimeoutMs = Math.min(30_000, Math.max(1_000, Math.floor(workloadTimeoutMs * 0.75)));
  const connectTimeoutMs = Math.min(10_000, Math.max(1_000, Math.floor(workloadTimeoutMs * 0.5)));

  return {
    workloadTimeoutMs,
    cleanupBudgetMs,
    joinBudgetMs,
    disposeBudgetMs,
    dbTeardownTimeoutMs,
    nodeTestTimeoutMs,
    statementTimeoutMs,
    connectTimeoutMs,
  };
}

export interface DeadlineTracker {
  readonly deadlineAtMs: number;
  remainingMs(capMs?: number): number;
}

/** Tracks remaining milliseconds against a single shared monotonic absolute deadline. */
export function createDeadlineTracker(
  budgetMs: number,
  nowMs: () => number = () => performance.now(),
): DeadlineTracker {
  const deadlineAtMs = nowMs() + Math.max(0, budgetMs);
  return {
    deadlineAtMs,
    remainingMs(capMs?: number): number {
      const rem = Math.max(0, deadlineAtMs - nowMs());
      return capMs === undefined ? rem : Math.min(rem, Math.max(0, capMs));
    },
  };
}

export function abortErrorFromSignal(signal: AbortSignal, fallbackMessage = 'Operation aborted'): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  if (reason !== undefined) return new Error(String(reason));
  return new Error(fallbackMessage);
}

/** Sleeps for `ms`, rejecting immediately if `signal` is or becomes aborted. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortErrorFromSignal(signal, 'Sleep aborted'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(abortErrorFromSignal(signal!, 'Sleep aborted'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Awaits `promise` unless `signal` aborts first; never leaks unhandled rejections on abort. */
export function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortErrorFromSignal(signal, 'Awaited operation aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      void promise.catch(() => undefined);
      reject(abortErrorFromSignal(signal, 'Awaited operation aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export type BoundedWaitResult<T> =
  | { readonly settled: true; readonly ok: true; readonly value: T }
  | { readonly settled: true; readonly ok: false; readonly error: unknown }
  | { readonly settled: false };

/**
 * Awaits `promise` up to `timeoutMs` without throwing on rejection or leaking unhandled
 * rejections if `promise` settles after the timeout expires.
 */
export function awaitBounded<T>(promise: Promise<T>, timeoutMs: number): Promise<BoundedWaitResult<T>> {
  return new Promise<BoundedWaitResult<T>>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      void promise.catch(() => undefined);
      resolve({ settled: false });
    }, Math.max(0, timeoutMs));

    promise.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ settled: true, ok: true, value });
      },
      (error: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ settled: true, ok: false, error });
      },
    );
  });
}

export type PrimaryFailureState =
  | { readonly failed: false }
  | { readonly failed: true; readonly error: unknown };

export interface NamedTask {
  readonly name: string;
  readonly promise: Promise<unknown>;
}

export interface BoundedTasksJoinResult {
  readonly unresolvedTasks: readonly string[];
  readonly secondaryErrors: readonly { readonly task: string; readonly error: unknown }[];
}

/**
 * Waits up to `timeoutMs` for all `tasks` to settle, returning every task that failed
 * to settle in time plus every secondary rejection distinct from `primaryFailure`.
 */
export async function awaitNamedTasksBounded(
  tasks: readonly NamedTask[],
  timeoutMs: number,
  primaryFailure: PrimaryFailureState = { failed: false },
): Promise<BoundedTasksJoinResult> {
  if (tasks.length === 0) {
    return { unresolvedTasks: [], secondaryErrors: [] };
  }

  const states = tasks.map((task) => {
    const entry: {
      readonly name: string;
      settled: boolean;
      rejected: boolean;
      error: unknown;
      tracked: Promise<void>;
    } = {
      name: task.name,
      settled: false,
      rejected: false,
      error: undefined,
      tracked: Promise.resolve(),
    };
    entry.tracked = task.promise.then(
      () => {
        entry.settled = true;
      },
      (err: unknown) => {
        entry.settled = true;
        entry.rejected = true;
        entry.error = err;
      },
    );
    return entry;
  });

  await awaitBounded(Promise.allSettled(states.map((s) => s.tracked)), timeoutMs);

  const unresolvedTasks: string[] = [];
  const secondaryErrors: Array<{ readonly task: string; readonly error: unknown }> = [];
  for (const s of states) {
    if (!s.settled) {
      unresolvedTasks.push(s.name);
    } else if (s.rejected && (!primaryFailure.failed || s.error !== primaryFailure.error)) {
      secondaryErrors.push({ task: s.name, error: s.error });
    }
  }
  return { unresolvedTasks, secondaryErrors };
}

export interface UnresolvedResource {
  readonly kind: 'task' | 'replica_dispose' | 'route_gate' | 'cleanup';
  readonly id: string;
  readonly detail: string;
}

export interface TeardownFailureRecord {
  readonly kind: 'task_secondary_error' | 'replica_dispose_error' | 'route_gate_error' | 'cleanup_error';
  readonly id: string;
  readonly error: unknown;
}

export interface SoakTeardownSummary {
  readonly unresolved: readonly UnresolvedResource[];
  readonly failures: readonly TeardownFailureRecord[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Aggregated error preserving every unresolved resource and secondary teardown failure. */
export class SoakTeardownError extends Error {
  readonly unresolved: readonly UnresolvedResource[];
  readonly failures: readonly TeardownFailureRecord[];
  readonly errors: readonly unknown[];

  constructor(summary: SoakTeardownSummary) {
    const unresolved = [...summary.unresolved];
    const failures = [...summary.failures];
    const parts: string[] = [];
    if (unresolved.length > 0) {
      parts.push(
        `unresolved=[${unresolved.map((u) => `${u.kind}:${u.id} (${u.detail})`).join('; ')}]`,
      );
    }
    if (failures.length > 0) {
      parts.push(
        `failures=[${failures.map((f) => `${f.kind}:${f.id}: ${errorMessage(f.error)}`).join('; ')}]`,
      );
    }
    const errors = failures.map((f) => f.error);
    super(`Soak teardown incomplete: ${parts.join(', ')}`, {
      cause: errors.length === 1 ? errors[0] : errors.length > 1 ? new AggregateError(errors, 'Soak teardown failures') : undefined,
    });
    this.name = 'SoakTeardownError';
    this.unresolved = unresolved;
    this.failures = failures;
    this.errors = errors;
  }
}

/**
 * Losslessly reports `primaryFailure` (when `failed: true`, including `Promise.reject(undefined)`)
 * together with any unresolved resources or secondary teardown failures. Preserves `Error`
 * identity and any existing `.cause`, and fails loudly if cleanup fails on an otherwise passing run.
 */
export function finalizeSoakOutcome(primaryFailure: PrimaryFailureState, summary: SoakTeardownSummary): never | void {
  const hasTeardownIssues = summary.unresolved.length > 0 || summary.failures.length > 0;
  if (!hasTeardownIssues) {
    if (primaryFailure.failed) {
      throw primaryFailure.error;
    }
    return;
  }

  const teardownError = new SoakTeardownError(summary);
  if (!primaryFailure.failed) {
    throw teardownError;
  }

  if (primaryFailure.error instanceof Error) {
    try {
      const previous = primaryFailure.error.cause;
      const cause = previous === undefined ? teardownError : new AggregateError(
        [previous, teardownError],
        'Multiple causes: primary error cause and soak teardown failure',
      );
      primaryFailure.error.cause = cause;
      if (primaryFailure.error.cause !== cause) throw new Error('cause was not retained');
    } catch {
      throw new AggregateError([primaryFailure.error, teardownError],
        'Soak workload and teardown failed', { cause: primaryFailure.error });
    }
    throw primaryFailure.error;
  }

  throw new Error(
    `Primary failure (${String(primaryFailure.error)}) with teardown issues: ${teardownError.message}`,
    { cause: teardownError },
  );
}

export interface CancellablePoolOptions {
  connectionString?: string;
  connectionTimeoutMillis?: number;
  statement_timeout?: number | false;
  max?: number;
  allowExitOnIdle?: boolean;
}

export interface CancellablePoolClientConstructor {
  new (config?: CancellablePoolOptions): {
    readonly connectionParameters?: {
      readonly statement_timeout?: unknown;
      readonly options?: unknown;
    };
    getStartupConf?: () => Record<string, unknown>;
  };
}

export interface CancellablePoolInput {
  connect: (...args: never[]) => Promise<object>;
  query: (...args: never[]) => unknown;
  options?: CancellablePoolOptions;
  readonly totalCount?: number;
  Client?: CancellablePoolClientConstructor;
}

/** Tracks an outstanding checkout through any subsequent abort-driven socket close. */
export class PoolCleanup {
  private readonly pending = new Set<Promise<void>>();

  track(work: Promise<unknown>): void {
    const done = work.then(() => {}, () => {}).finally(() => this.pending.delete(done));
    this.pending.add(done);
  }

  async drain(timeoutMs: number): Promise<boolean> {
    const deadline = createDeadlineTracker(timeoutMs);
    while (this.pending.size) {
      const result = await awaitBounded(Promise.all(this.pending), deadline.remainingMs());
      if (!result.settled || !result.ok) return false;
    }
    return true;
  }
}

export interface CancellableTestPoolOptions {
  readonly cleanup?: PoolCleanup;
  readonly signal: AbortSignal;
  /** Native PG startup `statement_timeout` (ms), configured before any connection. */
  readonly statementTimeoutMs?: number;
  /** Native `pg-pool` `connectionTimeoutMillis` (ms), configured before any connection. */
  readonly connectTimeoutMs?: number;
  /**
   * Optional teardown failure sink for unexpected client `'error'` events emitted during
   * lease/socket destroy. Routed as `'cleanup_error'` records for {@link finalizeSoakOutcome}.
   */
  readonly onTeardownError?: (failure: TeardownFailureRecord) => void;
}

interface RawPoolClient {
  query: (...args: unknown[]) => unknown;
  release: (err?: boolean | Error) => void;
  on?: (event: string, listener: (err: Error) => void) => unknown;
}

interface ActiveLease {
  readonly client: RawPoolClient;
  released: boolean;
  aborted: boolean;
  readonly inFlightRejects: Set<(err: unknown) => void>;
  readonly forceAbort: (reason: unknown) => void;
}

const URI_TIMEOUT_OVERRIDE_PARAMS = [
  'statement_timeout',
  'query_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'connect_timeout',
  'options',
] as const;

function validatePositiveIntOption(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer; received ${String(value)}`);
  }
  return value;
}

function assertNoUriTimeoutOverrides(connectionString: string | undefined): void {
  if (!connectionString) return;
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    return;
  }
  for (const key of URI_TIMEOUT_OVERRIDE_PARAMS) {
    for (const paramKey of parsed.searchParams.keys()) {
      if (paramKey.toLowerCase() === key) {
        throw new Error(`connectionString must not override native pool timeout setting "${paramKey}"`);
      }
    }
  }
}

function configureAndVerifyNativePoolTimeouts(
  pool: CancellablePoolInput,
  connectTimeoutMs: number | undefined,
  statementTimeoutMs: number | undefined,
): void {
  if (connectTimeoutMs === undefined && statementTimeoutMs === undefined) {
    return;
  }
  if (pool.totalCount !== undefined && pool.totalCount > 0) {
    throw new Error('Cannot configure native pool timeouts after connections have already been opened');
  }
  if (!pool.options) {
    throw new Error('Pool options are required to configure native connectionTimeoutMillis and statement_timeout');
  }

  assertNoUriTimeoutOverrides(pool.options.connectionString);

  if (connectTimeoutMs !== undefined) {
    pool.options.connectionTimeoutMillis = validatePositiveIntOption(connectTimeoutMs, 'connectTimeoutMs');
  }
  if (statementTimeoutMs !== undefined) {
    pool.options.statement_timeout = validatePositiveIntOption(statementTimeoutMs, 'statementTimeoutMs');
  }

  if (pool.Client) {
    const probe = new pool.Client(pool.options);
    if (statementTimeoutMs !== undefined) {
      const startupConf = probe.getStartupConf?.();
      if (startupConf && startupConf['statement_timeout'] !== String(statementTimeoutMs)) {
        throw new Error(
          `Native PG startup statement_timeout did not match ${statementTimeoutMs}; got ${String(startupConf['statement_timeout'])}`,
        );
      }
      if (probe.connectionParameters && probe.connectionParameters.statement_timeout !== statementTimeoutMs) {
        throw new Error(
          `Native PG connectionParameters.statement_timeout did not match ${statementTimeoutMs}; got ${String(probe.connectionParameters.statement_timeout)}`,
        );
      }
      if (probe.connectionParameters?.options !== undefined) {
        throw new Error('Native PG connectionParameters.options must be undefined to avoid overriding statement_timeout');
      }
    }
  }
}

function isExpectedCancellationError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === '57014' || code === '57P01') return true;
  const message = (err as { message?: unknown }).message;
  if (typeof message !== 'string') return false;
  return (
    message.includes('Connection terminated') ||
    message.includes('Query read timeout') ||
    message.includes('Client has encountered a connection error')
  );
}

function reportUnroutedCleanupError(clientId: string, err: unknown): void {
  try {
    const detail =
      err instanceof Error
        ? (err.stack ?? `${err.name}: ${err.message}`)
        : `Unexpected client error (${clientId}): ${String(err)}`;
    process.emitWarning(detail, {
      type: 'SoakTeardownCleanupError',
      detail: `Unexpected error emitted on destroyed test pool client "${clientId}"`,
    });
  } catch {
    // Never allow reporting failure to escape an EventEmitter listener.
  }
}

function attachTerminationAbsorber(
  client: RawPoolClient,
  absorbed: WeakSet<object>,
  clientId: string,
  onTeardownError?: (failure: TeardownFailureRecord) => void,
): void {
  if (typeof client.on !== 'function' || absorbed.has(client)) return;
  absorbed.add(client);
  client.on('error', (err: unknown) => {
    if (isExpectedCancellationError(err)) return;
    if (onTeardownError) {
      try {
        onTeardownError({
          kind: 'cleanup_error',
          id: clientId,
          error: err,
        });
        return;
      } catch {
        // Fall back to warning emission so a failing sink never throws from the listener.
      }
    }
    reportUnroutedCleanupError(clientId, err);
  });
}

/**
 * Configures native `pg-pool` `connectionTimeoutMillis` and startup `statement_timeout`
 * before any connection, cancels active queries on `signal` abort, fences post-abort work,
 * and makes client release idempotent.
 */
export function createCancellableTestPool<P extends CancellablePoolInput>(
  pool: P,
  options: CancellableTestPoolOptions,
): P {
  const { signal, statementTimeoutMs, connectTimeoutMs, onTeardownError } = options;
  configureAndVerifyNativePoolTimeouts(pool, connectTimeoutMs, statementTimeoutMs);

  const absorberAttached = new WeakSet<object>();
  const monitorDestroy = (client: RawPoolClient) => {
    if (absorberAttached.has(client)) return;
    attachTerminationAbsorber(client, absorberAttached, getClientId(client), onTeardownError);
    if (options.cleanup && client.on) {
      options.cleanup.track(new Promise<void>(resolve => client.on?.('end', () => resolve())));
    }
  };
  const activeLeases = new Set<ActiveLease>();
  let clientSeq = 0;
  const clientIds = new WeakMap<object, string>();
  const getClientId = (rawClient: RawPoolClient): string => {
    let id = clientIds.get(rawClient);
    if (!id) {
      clientSeq += 1;
      id = `pool-client-${clientSeq}`;
      clientIds.set(rawClient, id);
    }
    return id;
  };

  const abortErr = () => abortErrorFromSignal(signal, 'Database operation aborted');

  const abortAllLeases = (reason: unknown) => {
    for (const lease of [...activeLeases]) {
      lease.forceAbort(reason);
    }
  };

  if (signal.aborted) {
    abortAllLeases(abortErr());
  } else {
    signal.addEventListener('abort', () => abortAllLeases(abortErr()), { once: true });
  }

  const origConnect = pool.connect;

  const safeDestroyRawClient = (rawClient: RawPoolClient) => {
    monitorDestroy(rawClient);
    try {
      rawClient.release(true);
    } catch {
      // Ignore if already released by pool teardown.
    }
  };

  const runClientQueryOnLease = (
    lease: ActiveLease,
    origClientQuery: (...args: unknown[]) => unknown,
    args: unknown[],
  ): Promise<unknown> => {
    if (signal.aborted || lease.aborted) {
      return Promise.reject(abortErr());
    }
    if (lease.released) {
      return Promise.reject(new Error('Database client has already been released'));
    }

    let rawResult: unknown;
    try {
      rawResult = Reflect.apply(origClientQuery, lease.client, args);
    } catch (err) {
      return Promise.reject(err);
    }

    const rawPromise = Promise.resolve(rawResult);
    rawPromise.catch(() => undefined);

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const rejectOnAbort = (reason: unknown) => {
        if (settled) return;
        settled = true;
        lease.inFlightRejects.delete(rejectOnAbort);
        reject(reason);
      };

      lease.inFlightRejects.add(rejectOnAbort);
      if (signal.aborted || lease.aborted) {
        rejectOnAbort(abortErr());
        return;
      }

      rawPromise.then(
        (res) => {
          if (settled) return;
          settled = true;
          lease.inFlightRejects.delete(rejectOnAbort);
          resolve(res);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          lease.inFlightRejects.delete(rejectOnAbort);
          reject(err);
        },
      );
    });
  };

  return new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return connectWithAbortWrapped;
      }
      if (prop === 'query') {
        return async (...args: unknown[]) => {
          if (signal.aborted) {
            throw abortErr();
          }
          const client = await connectWithAbortWrapped();
          let releaseArg: boolean | Error | undefined;
          try {
            return await (client.query(...args) as Promise<unknown>);
          } catch (err) {
            releaseArg = signal.aborted ? true : err instanceof Error ? err : new Error(String(err));
            throw err;
          } finally {
            client.release(releaseArg);
          }
        };
      }
      const member = Reflect.get(target, prop, target);
      return typeof member === 'function' ? member.bind(target) : Reflect.get(target, prop, receiver);
    },
  });

  function wrapConnectedClient(rawClient: RawPoolClient): RawPoolClient {
    const origClientQuery = rawClient.query.bind(rawClient);
    const origClientRelease = rawClient.release.bind(rawClient);

    const releaseOnce = (err?: boolean | Error) => {
      if (lease.released) return;
      lease.released = true;
      activeLeases.delete(lease);
      // pg-pool destroys the socket on any truthy release argument, including
      // the original query error. Subscribe before release can emit events.
      if (err) {
        monitorDestroy(rawClient);
      }
      try {
        origClientRelease(err);
      } catch {
        // Ignore if underlying pool already purged this client.
      }
    };

    const lease: ActiveLease = {
      client: rawClient,
      released: false,
      aborted: false,
      inFlightRejects: new Set(),
      forceAbort: (reason: unknown) => {
        if (lease.aborted) return;
        lease.aborted = true;
        const rejects = [...lease.inFlightRejects];
        lease.inFlightRejects.clear();
        for (const rejectFn of rejects) {
          rejectFn(reason);
        }
        releaseOnce(true);
      },
    };

    activeLeases.add(lease);

    return new Proxy(rawClient, {
      get(c, p, r) {
        if (p === 'query') {
          return (...args: unknown[]) => runClientQueryOnLease(lease, origClientQuery, args);
        }
        if (p === 'release') {
          return (err?: boolean | Error) => releaseOnce(err);
        }
        const member = Reflect.get(c, p, c);
        return typeof member === 'function' ? member.bind(c) : Reflect.get(c, p, r);
      },
    });
  }

  function connectWithAbortWrapped(...connectArgs: never[]): Promise<RawPoolClient> {
    if (signal.aborted) {
      return Promise.reject(abortErr());
    }
    const connectPromise = origConnect.apply(pool, connectArgs) as Promise<RawPoolClient>;
    let settledByCaller = false;
    const checkout = awaitWithAbort(connectPromise, signal).then(
      (rawClient) => {
        settledByCaller = true;
        if (signal.aborted) {
          safeDestroyRawClient(rawClient);
          throw abortErr();
        }
        return wrapConnectedClient(rawClient);
      },
      (err: unknown) => {
        if (!settledByCaller) {
          settledByCaller = true;
          const late = connectPromise.then(
            (lateClient) => safeDestroyRawClient(lateClient),
            () => undefined,
          );
          options.cleanup?.track(late);
        }
        throw err;
      },
    );
    options.cleanup?.track(checkout);
    return checkout;
  }
}

export interface DisposableReplicaLike {
  readonly slotIndex: number;
  readonly executorId: string;
  readonly dispose: (timeoutMs?: number) => Promise<void>;
}

/**
 * Disposes every created replica within `timeoutMs`, invoking `onStall` once if any
 * replica hangs past the deadline so stuck DB work can be cancelled, and collecting
 * every disposal error or unresolved replica without swallowing failures.
 */
export async function disposeReplicasBounded(
  replicas: Iterable<DisposableReplicaLike>,
  timeoutMs: number,
  onStall?: () => void,
): Promise<{
  readonly unresolved: readonly UnresolvedResource[];
  readonly failures: readonly TeardownFailureRecord[];
}> {
  const list = [...replicas];
  if (list.length === 0) {
    return { unresolved: [], failures: [] };
  }

  let stalledTriggered = false;
  const results = await Promise.all(
    list.map(async (replica) => {
      const id = `slot-${replica.slotIndex}:${replica.executorId}`;
      const res = await awaitBounded(Promise.resolve().then(() => replica.dispose(timeoutMs)), timeoutMs);
      if (!res.settled && !stalledTriggered) {
        stalledTriggered = true;
        onStall?.();
      }
      return { id, res };
    }),
  );

  const unresolved: UnresolvedResource[] = [];
  const failures: TeardownFailureRecord[] = [];
  for (const { id, res } of results) {
    if (!res.settled) {
      unresolved.push({
        kind: 'replica_dispose',
        id,
        detail: `dispose did not finish within ${timeoutMs}ms`,
      });
    } else if (!res.ok) {
      failures.push({
        kind: 'replica_dispose_error',
        id,
        error: res.error,
      });
    }
  }
  return { unresolved, failures };
}
