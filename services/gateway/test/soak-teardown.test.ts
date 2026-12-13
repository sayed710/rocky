import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  SoakTeardownError,
  awaitBounded,
  awaitNamedTasksBounded,
  computeSoakBudget,
  createCancellableTestPool,
  PoolCleanup,
  createDeadlineTracker,
  disposeReplicasBounded,
  finalizeSoakOutcome,
  type PrimaryFailureState,
  type TeardownFailureRecord,
  type UnresolvedResource,
} from './support/soak-teardown.js';

interface MockPgClient extends EventEmitter {
  query: (...args: unknown[]) => Promise<unknown>;
  release: (err?: boolean | Error) => void;
  readonly releaseCalls: Array<boolean | Error | undefined>;
}

function createMockEmitterClient(options?: {
  onRelease?: (client: MockPgClient, err?: boolean | Error) => void;
}): MockPgClient {
  const emitter = new EventEmitter();
  const releaseCalls: Array<boolean | Error | undefined> = [];
  const client = Object.assign(emitter, {
    releaseCalls,
    async query() {
      return new Promise<never>(() => {});
    },
    release(err?: boolean | Error) {
      releaseCalls.push(err);
      options?.onRelease?.(client, err);
    },
  });
  return client;
}

function createMockRawPool(clients: MockPgClient[]) {
  let index = 0;
  return {
    options: { max: 4 } as {
      max: number;
      connectionTimeoutMillis?: number;
      statement_timeout?: number;
    },
    totalCount: 0,
    async connect(): Promise<MockPgClient> {
      const client = clients[index];
      if (!client) {
        throw new Error(`Unexpected connect() call #${index + 1}`);
      }
      index += 1;
      return client;
    },
    async query() {
      throw new Error('rawPool.query should be routed through wrapped connect');
    },
  };
}

test('failed pool.query tracks release(error) through socket end without replacing the query error', async () => {
  const controller = new AbortController();
  const cleanup = new PoolCleanup();
  const failures: TeardownFailureRecord[] = [];
  const queryError = new Error('statement failed');
  const closeError = new Error('socket failed while closing');
  const client = createMockEmitterClient();
  client.query = async () => { throw queryError; };
  const pool = createCancellableTestPool(createMockRawPool([client]), {
    signal: controller.signal, cleanup, onTeardownError: f => failures.push(f),
  });
  await assert.rejects(pool.query(), err => err === queryError);
  assert.deepEqual(client.releaseCalls, [queryError]);
  assert.equal(await cleanup.drain(5), false);
  controller.abort();
  client.emit('error', closeError);
  client.emit('end');
  assert.equal(await cleanup.drain(1000), true);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.error, closeError);
  assert.throws(() => finalizeSoakOutcome({ failed: true, error: queryError },
    { unresolved: [], failures }), err => err === queryError && queryError.cause instanceof SoakTeardownError);
});

test('a late checkout remains tracked until end and reports errors across event loop turns', async () => {
  const controller = new AbortController();
  const cleanup = new PoolCleanup();
  const failures: TeardownFailureRecord[] = [];
  const raw = createMockRawPool([]);
  let connect!: (client: MockPgClient) => void;
  raw.connect = () => new Promise(resolve => { connect = resolve; });
  const pool = createCancellableTestPool(raw, {
    signal: controller.signal, cleanup, onTeardownError: f => failures.push(f),
  });
  const result = assert.rejects(pool.connect());
  controller.abort();
  const draining = cleanup.drain(2000);
  await result;
  await new Promise<void>(resolve => setImmediate(resolve));
  const client = createMockEmitterClient();
  connect(client);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(client.releaseCalls, [true]);
  assert.equal(await cleanup.drain(5), false);
  const late = new Error('socket failed after release');
  client.emit('error', late);
  client.emit('end');
  assert.equal(await draining, true);
  assert.equal(failures[0]?.error, late);
  assert.throws(() => finalizeSoakOutcome({ failed: false }, { unresolved: [], failures }), SoakTeardownError);
});

test('asynchronous unexpected PostgreSQL error during aborted lease destroy routes to teardown failure aggregation and preserves primary workload failure', async () => {
  const controller = new AbortController();
  const failures: TeardownFailureRecord[] = [];
  const rawClient = createMockEmitterClient();
  const rawPool = createMockRawPool([rawClient]);

  const pool = createCancellableTestPool(rawPool, {
    signal: controller.signal,
    statementTimeoutMs: 5_000,
    connectTimeoutMs: 2_000,
    onTeardownError: (record) => failures.push(record),
  });

  const leased = (await pool.connect()) as MockPgClient;
  const inFlight = leased.query('SELECT pg_sleep(10)');

  const workloadErr = new Error('primary soak assertion failed');
  const unexpectedPgErr = Object.assign(new Error('unexpected backend error during destroy'), {
    code: 'XX000',
  });

  const primaryFailure: PrimaryFailureState = { failed: true, error: workloadErr };
  controller.abort(workloadErr);
  await assert.rejects(() => inFlight, (err: unknown) => err === workloadErr);
  assert.deepEqual(rawClient.releaseCalls, [true]);

  // Normal execution path: pg socket/client emits 'error' asynchronously after release(true).
  await new Promise<void>((resolve) => {
    setImmediate(() => {
      rawClient.emit('error', unexpectedPgErr);
      resolve();
    });
  });

  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.kind, 'cleanup_error');
  assert.equal(failures[0]?.error, unexpectedPgErr);

  assert.throws(
    () => finalizeSoakOutcome(primaryFailure, { unresolved: [], failures }),
    (thrown: unknown) => {
      assert.equal(thrown, workloadErr, 'original workload Error identity must be preserved');
      const cause = (thrown as Error).cause;
      assert.ok(cause instanceof SoakTeardownError);
      assert.equal(cause.failures.length, 1);
      assert.equal(cause.failures[0]?.kind, 'cleanup_error');
      assert.equal(cause.failures[0]?.error, unexpectedPgErr);
      assert.deepEqual(cause.errors, [unexpectedPgErr]);
      return true;
    },
  );
});

test('asynchronous unexpected PostgreSQL error fails loudly via SoakTeardownError when workload otherwise passed and preserves prior primary cause when workload failed', async () => {
  // 1) Passing workload must still fail loudly with SoakTeardownError carrying cleanup_error
  {
    const controller = new AbortController();
    const failures: TeardownFailureRecord[] = [];
    const rawClient = createMockEmitterClient();
    const pool = createCancellableTestPool(createMockRawPool([rawClient]), {
      signal: controller.signal,
      onTeardownError: (record) => failures.push(record),
    });

    const leased = (await pool.connect()) as MockPgClient;
    leased.release(true);

    const unexpectedErr = Object.assign(new Error('fatal socket reset'), { code: '08006' });
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        rawClient.emit('error', unexpectedErr);
        resolve();
      }, 5);
    });

    assert.throws(
      () => finalizeSoakOutcome({ failed: false }, { unresolved: [], failures }),
      (thrown: unknown) => {
        assert.ok(thrown instanceof SoakTeardownError);
        assert.equal(thrown.failures.length, 1);
        assert.equal(thrown.failures[0]?.kind, 'cleanup_error');
        assert.equal(thrown.failures[0]?.error, unexpectedErr);
        return true;
      },
    );
  }

  // 2) Workload Error with pre-existing .cause keeps both prior cause and SoakTeardownError
  {
    const controller = new AbortController();
    const failures: TeardownFailureRecord[] = [];
    const rawClient = createMockEmitterClient();
    const pool = createCancellableTestPool(createMockRawPool([rawClient]), {
      signal: controller.signal,
      onTeardownError: (record) => failures.push(record),
    });

    await pool.connect();
    const priorCause = new Error('root SQL cause');
    const workloadErr = new Error('workload failed', { cause: priorCause });
    controller.abort(workloadErr);

    const unexpectedErr = Object.assign(new Error('unexpected protocol error'), { code: '08P01' });
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        rawClient.emit('error', unexpectedErr);
        resolve();
      });
    });

    assert.throws(
      () => finalizeSoakOutcome({ failed: true, error: workloadErr }, { unresolved: [], failures }),
      (thrown: unknown) => {
        assert.equal(thrown, workloadErr);
        const outerCause = (thrown as Error).cause;
        assert.ok(outerCause instanceof AggregateError);
        assert.equal(outerCause.errors[0], priorCause);
        assert.ok(outerCause.errors[1] instanceof SoakTeardownError);
        assert.equal(outerCause.errors[1].failures[0]?.kind, 'cleanup_error');
        assert.equal(outerCause.errors[1].failures[0]?.error, unexpectedErr);
        return true;
      },
    );
  }
});

test('expected cancellation errors remain quiet without teardown failures or warnings', async () => {
  const warnings: Error[] = [];
  const onWarning = (w: Error) => {
    warnings.push(w);
  };
  process.on('warning', onWarning);

  try {
    const controller = new AbortController();
    const failures: TeardownFailureRecord[] = [];
    const rawClient = createMockEmitterClient();
    const pool = createCancellableTestPool(createMockRawPool([rawClient]), {
      signal: controller.signal,
      onTeardownError: (record) => failures.push(record),
    });

    await pool.connect();
    controller.abort(new Error('SOAK_TIMEOUT_MS reached'));

    const expectedErrors: Error[] = [
      Object.assign(new Error('canceling statement due to user request'), { code: '57014' }),
      Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }),
      new Error('Connection terminated unexpectedly'),
      new Error('Query read timeout'),
      new Error('Client has encountered a connection error and is not queryable'),
    ];

    await new Promise<void>((resolve) => {
      setImmediate(() => {
        for (const err of expectedErrors) {
          rawClient.emit('error', err);
        }
        setImmediate(resolve);
      });
    });

    assert.deepEqual(failures, [], 'expected cancellation errors must not create teardown failures');
    assert.deepEqual(warnings, [], 'expected cancellation errors must not emit warnings');
    assert.doesNotThrow(() => finalizeSoakOutcome({ failed: false }, { unresolved: [], failures }));
  } finally {
    process.off('warning', onWarning);
  }
});

test('parallel teardown/timeout paths aggregate asynchronous client errors alongside task joins and stalled replica disposal', async () => {
  const budget = computeSoakBudget(10_000);
  const controller = new AbortController();
  const cleanup = createDeadlineTracker(budget.cleanupBudgetMs);
  const unresolved: UnresolvedResource[] = [];
  const failures: TeardownFailureRecord[] = [];

  const clientA = createMockEmitterClient();
  const clientB = createMockEmitterClient();
  let resolveLateConnect!: (c: MockPgClient) => void;
  let connectSeq = 0;
  const rawPool = {
    options: { max: 4 },
    totalCount: 0,
    async connect(): Promise<MockPgClient> {
      connectSeq += 1;
      if (connectSeq === 1) return clientA;
      return new Promise<MockPgClient>((resolve) => {
        resolveLateConnect = resolve;
      });
    },
    async query() {
      return { rows: [] };
    },
  };

  const pool = createCancellableTestPool(rawPool, {
    signal: controller.signal,
    onTeardownError: (record) => failures.push(record),
  });

  const leasedA = (await pool.connect()) as MockPgClient;
  // Observe both rejections before the disposal timer can abort either operation.
  const hungQueryA = assert.rejects(leasedA.query('SELECT 1'), /Replica dispose timed out/);
  const pendingConnectB = assert.rejects(pool.connect(), /Replica dispose timed out/);

  const primaryErr = new Error('primary workload failure');
  const secondaryTaskErr = new Error('background game task failed');
  const stallDisposeErr = new Error('replica dispose error');
  const lateClientUnexpectedErr = Object.assign(new Error('late connect unexpected PG failure'), {
    code: '53300',
  });

  // Trigger parallel teardown: gate abort + task join + replica dispose (with onStall aborting pool).
  const joinWaitMs = cleanup.remainingMs(25);
  const [gateRes, joinRes, disposeRes] = await Promise.all([
    awaitBounded(
      new Promise<void>((resolve) => setTimeout(resolve, 5)),
      joinWaitMs,
    ),
    awaitNamedTasksBounded(
      [
        { name: 'primary-task', promise: Promise.reject(primaryErr) },
        { name: 'secondary-task', promise: Promise.reject(secondaryTaskErr) },
        { name: 'hung-task', promise: new Promise<void>(() => {}) },
      ],
      joinWaitMs,
      { failed: true, error: primaryErr },
    ),
    disposeReplicasBounded(
      [
        { slotIndex: 0, executorId: 'exec-hung', dispose: () => new Promise<void>(() => {}) },
        { slotIndex: 1, executorId: 'exec-err', dispose: () => Promise.reject(stallDisposeErr) },
      ],
      20,
      () => {
        if (!controller.signal.aborted) {
          controller.abort(new Error('Replica dispose timed out during soak teardown'));
        }
      },
    ),
  ]);

  assert.equal(gateRes.settled, true);
  await Promise.all([hungQueryA, pendingConnectB]);

  // Client A emits expected 57P01 (quiet), while late client B arrives post-abort, gets destroyed,
  // and emits an unexpected 53300 error asynchronously.
  resolveLateConnect(clientB);
  await new Promise<void>((resolve) => {
    setImmediate(() => {
      clientA.emit('error', Object.assign(new Error('terminating connection'), { code: '57P01' }));
      setImmediate(() => {
        clientB.emit('error', lateClientUnexpectedErr);
        resolve();
      });
    });
  });

  for (const taskName of joinRes.unresolvedTasks) {
    unresolved.push({ kind: 'task', id: taskName, detail: `did not settle within ${joinWaitMs}ms` });
  }
  for (const sec of joinRes.secondaryErrors) {
    failures.push({ kind: 'task_secondary_error', id: sec.task, error: sec.error });
  }
  unresolved.push(...disposeRes.unresolved);
  failures.push(...disposeRes.failures);

  assert.throws(
    () => finalizeSoakOutcome({ failed: true, error: primaryErr }, { unresolved, failures }),
    (thrown: unknown) => {
      assert.equal(thrown, primaryErr);
      const cause = (thrown as Error).cause;
      assert.ok(cause instanceof SoakTeardownError);
      assert.deepEqual(
        cause.unresolved.map((u) => u.id),
        ['hung-task', 'slot-0:exec-hung'],
      );
      assert.deepEqual(
        cause.failures.map((f) => [f.kind, f.id]),
        [
          ['cleanup_error', 'pool-client-2'],
          ['task_secondary_error', 'secondary-task'],
          ['replica_dispose_error', 'slot-1:exec-err'],
        ],
      );
      return true;
    },
  );
});

test('late events after finalizeSoakOutcome, synchronous release errors, default missing sink, and throwing sinks are safe', async () => {
  const warnings: Error[] = [];
  const onWarning = (w: Error) => {
    warnings.push(w);
  };
  process.on('warning', onWarning);

  try {
    // 1) Late error after finalizeSoakOutcome must not throw or mutate thrown SoakTeardownError
    const controller1 = new AbortController();
    const failures1: TeardownFailureRecord[] = [];
    const client1 = createMockEmitterClient({
      onRelease(c, err) {
        if (err === true) {
          // Synchronous unexpected error during release(true) must also be routed, not swallowed
          c.emit('error', new Error('sync release failure'));
        }
      },
    });
    const pool1 = createCancellableTestPool(createMockRawPool([client1]), {
      signal: controller1.signal,
      onTeardownError: (record) => failures1.push(record),
    });

    await pool1.connect();
    controller1.abort(new Error('abort 1'));

    let caughtTeardown: SoakTeardownError | undefined;
    try {
      finalizeSoakOutcome({ failed: false }, { unresolved: [], failures: failures1 });
    } catch (err) {
      caughtTeardown = err as SoakTeardownError;
    }
    assert.ok(caughtTeardown instanceof SoakTeardownError);
    assert.equal(caughtTeardown.failures.length, 1);

    // Late error emitted after finalizeSoakOutcome already ran
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        client1.emit('error', new Error('late error after finalize'));
        resolve();
      });
    });
    assert.equal(caughtTeardown.failures.length, 1, 'already-reported SoakTeardownError must remain immutable');
    assert.equal(caughtTeardown.errors.length, 1);

    // 2) Default options (no onTeardownError) and throwing onTeardownError must never throw from listener
    const controller2 = new AbortController();
    const client2 = createMockEmitterClient();
    const pool2 = createCancellableTestPool(createMockRawPool([client2]), {
      signal: controller2.signal,
    });
    await pool2.connect();
    controller2.abort(new Error('abort 2'));

    const controller3 = new AbortController();
    const client3 = createMockEmitterClient();
    const pool3 = createCancellableTestPool(createMockRawPool([client3]), {
      signal: controller3.signal,
      onTeardownError: () => {
        throw new Error('sink exploded');
      },
    });
    await pool3.connect();
    controller3.abort(new Error('abort 3'));

    await new Promise<void>((resolve) => {
      setImmediate(() => {
        client2.emit('error', new Error('unrouted async error'));
        client3.emit('error', new Error('error hitting throwing sink'));
        setImmediate(resolve);
      });
    });

    const cleanupWarnings = warnings.filter((w) => w.name === 'SoakTeardownCleanupError');
    assert.equal(cleanupWarnings.length, 2, 'fallback warnings must surface unrouted/sink-failed cleanup errors safely');
  } finally {
    process.off('warning', onWarning);
  }
});

test('synchronous disposal failures do not prevent draining other replicas', async () => {
  const failure = new Error('sync');
  let drained = false;
  const result = await disposeReplicasBounded([
    { slotIndex: 0, executorId: 'a', dispose() { throw failure; } },
    { slotIndex: 1, executorId: 'b', async dispose() { drained = true; } },
  ], 500);
  assert.equal(drained, true);
  assert.equal(result.failures[0]?.error, failure);
  for (const error of [Object.freeze(new Error('frozen')),
    Object.defineProperty(new Error('accessor'), 'cause', { get() { throw new Error('getter'); } })]) {
    assert.throws(() => finalizeSoakOutcome({ failed: true, error }, result),
      e => e instanceof AggregateError && e.errors[0] === error && e.errors[1] instanceof SoakTeardownError);
  }
});
