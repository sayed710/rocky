/**
 * The adjudication worker's own logic, hermetically (Issue #124, ADR-0175): claiming, slicing,
 * renewal, the unresolved fallback, uncertain replies, release after publication, and stopping.
 * The real store and PostgreSQL are covered by adjudication-worker.integration.test.ts.
 */
import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { JobStatus, JobStepResult } from '@chess-platform/game';
import type { LogFields, Logger } from '@chess-platform/api';
import { AuthorityError, CommandOutcomeUnknownError } from '@chess-platform/realtime-gateway';
import {
  AdjudicationClaimExpiredError,
  AdjudicationClaimGrant,
  AdjudicationConflictError,
  type AdjudicationReleaseReceipt,
  type AdjudicationSettlementReceipt,
  type ClaimAdjudicationParams,
  type ClaimIntent,
  type RenewAdjudicationParams,
  type SettleAdjudicationParams,
} from '@chess-platform/persistence/pg';
import {
  AdjudicationWorker,
  stopReleaseRequestId,
  type AdjudicationChange,
  type AdjudicationWorkStore,
} from '../src/adjudication-worker.js';

const GAME = '018f2780-0000-7000-8000-000000000001';
const OP = '018f2780-0000-7000-8000-000000000002';
const EXECUTOR = '018f2780-0000-7000-8000-000000000003';
const CLAIM = '018f2780-0000-7000-8000-000000000004';

function step(status: JobStatus): JobStepResult {
  return { operationId: OP, status, workCompleted: 0, deltaWork: 0, slicesExecuted: 0, handlesReady: status === 'ready' };
}

class FakeStore implements AdjudicationWorkStore {
  claimable: Array<{ gameId: string; operationId: string; generation: string }> = [{ gameId: GAME, operationId: OP, generation: '0' }];
  stops: Array<{ gameId: string; stopOperationId: string }> = [];
  /** Statuses the proof job reports, one per step. */
  steps: JobStatus[] = ['active', 'active', 'ready'];
  readonly calls: string[] = [];
  readonly claims: ClaimAdjudicationParams[] = [];
  readonly settles: SettleAdjudicationParams[] = [];
  readonly releases: Array<{ gameId: string; releaseRequestId: string; at: number; expectedStopOperationId?: string }> = [];
  readonly renewals: RenewAdjudicationParams[] = [];
  claimFailures: Array<'conflict' | 'network'> = [];
  settleFailures: Array<'conflict' | 'network'> = [];
  releaseFailures = 0;
  releaseLostReplies = 0;
  /** The clock completion the settlement records: `stopped` when the game goes on. */
  completion: 'stopped' | 'terminal' | undefined;
  retained: number | undefined;
  leaseUntil = 1_000_000 + 30_000;
  enforceLease = false;
  stopWhenStepping: (() => void) | undefined;
  releaseClocksForWorker?: AdjudicationWorkStore['releaseClocksForWorker'];
  constructor(private readonly clock: { now: number }) {}

  async listClaimableAdjudications(limit = 20): Promise<Array<{ gameId: string; operationId: string; generation: string }>> {
    const page = this.claimable.slice(0, limit);
    this.claimable = this.claimable.slice(limit);
    return page;
  }
  readonly releaseQueries: Array<{ minAgeMs: number; exclude: readonly string[] }> = [];
  async listReleasableStops(_limit: number, minAgeMs: number, exclude: readonly string[]): Promise<Array<{ gameId: string; stopOperationId: string }>> {
    this.releaseQueries.push({ minAgeMs, exclude: [...exclude] });
    return this.stops.filter((s) => !exclude.includes(s.gameId));
  }
  cancelProofJob(_operationId?: string): void {
    this.calls.push('cancel');
  }
  grant(leaseUntil: number, gameId = GAME, operationId = OP, generation = '1', leaseRemainingMs?: number): AdjudicationClaimGrant {
    return new AdjudicationClaimGrant({
      gameId, operationId, claimId: CLAIM, executorId: EXECUTOR, generation,
      leaseUntil: new Date(leaseUntil),
      ...(leaseRemainingMs !== undefined ? { leaseRemainingMs } : {}),
      capability: Buffer.alloc(32, 7),
    });
  }
  async claimAdjudication(params: ClaimAdjudicationParams): Promise<AdjudicationClaimGrant> {
    this.claims.push(params);
    const failure = this.claimFailures.shift();
    if (failure === 'conflict') throw new AdjudicationConflictError('claimed elsewhere');
    if (failure === 'network') throw new Error('connection reset');
    return this.grant(this.leaseUntil, params.gameId, params.operationId, String(Number(params.expectedGeneration) + 1));
  }
  async renewAdjudication(params: RenewAdjudicationParams): Promise<AdjudicationClaimGrant> {
    this.renewals.push(params);
    this.leaseUntil = this.clock.now + params.extensionMs;
    return this.grant(this.leaseUntil, params.grant.gameId, params.grant.operationId, String(Number(params.grant.generation) + 1));
  }
  async createProofJob(_gameId: string, operationId: string, _signal?: AbortSignal): Promise<string> {
    this.calls.push(operationId === OP ? 'create' : `create:${operationId}`);
    return operationId;
  }
  stepProofJob(_operationId: string, budget: number): JobStepResult {
    this.calls.push(`step:${budget}`);
    this.stopWhenStepping?.();
    if (this.enforceLease && this.clock.now >= this.leaseUntil) {
      throw new AdjudicationConflictError('lease expired before step');
    }
    this.clock.now += 10_000;
    return step(budget === 0 ? 'active' : (this.steps.shift() ?? 'ready'));
  }
  escalations = 0;
  /** How many tiers the fake controller offers; each escalation re-runs `steps` from where it is. */
  tiers = 0;
  escalateProofJob(): boolean {
    this.calls.push('escalate');
    if (this.escalations >= this.tiers) return false;
    this.escalations++;
    return true;
  }
  concludeUnresolvedProofJob(): JobStepResult {
    this.calls.push('unresolved');
    return step('ready');
  }
  retainedResolutionAt(): number | undefined {
    return this.retained;
  }
  async settleAdjudication(params: SettleAdjudicationParams): Promise<AdjudicationSettlementReceipt> {
    this.settles.push(params);
    const failure = this.settleFailures.shift();
    if (failure === 'conflict') throw new AdjudicationConflictError('superseded');
    if (failure === 'network') throw new Error('connection reset');
    return { gameId: params.gameId, operationId: params.operationId, startedSeq: 3, finalSeq: 5, eventCount: 2, completedAt: params.resolutionAt,
      resolvedEvent: { clockCompletion: this.completion === undefined ? undefined : { kind: this.completion } },
    } as unknown as AdjudicationSettlementReceipt;
  }
  evictProofJob(_operationId?: string): boolean {
    this.calls.push('evict');
    return true;
  }
  async releaseClocks(params: { gameId: string; releaseRequestId: string; at: number; expectedStopOperationId?: string }): Promise<AdjudicationReleaseReceipt> {
    this.releases.push(params);
    if (this.releaseFailures > 0) {
      this.releaseFailures -= 1;
      throw new Error('database unreachable');
    }
    if (this.releaseLostReplies > 0) {
      // The release commits (the stop leaves discovery) but the reply is lost.
      this.releaseLostReplies -= 1;
      this.stops = this.stops.filter((s) => !(s.gameId === params.gameId && stopReleaseRequestId(s.stopOperationId) === params.releaseRequestId));
      throw new Error('connection reset after COMMIT');
    }
    this.stops = this.stops.filter((s) => !(s.gameId === params.gameId && stopReleaseRequestId(s.stopOperationId) === params.releaseRequestId));
    return { gameId: params.gameId, releaseRequestId: params.releaseRequestId, releaseSeq: 6 } as unknown as AdjudicationReleaseReceipt;
  }
}

function harness(configure?: (store: FakeStore) => void, failPublishes: Array<AdjudicationChange['kind']> = []) {
  const clock = { now: 1_000_000 };
  const mono = { now: 0 };
  const store = new FakeStore(clock);
  const origStep = store.stepProofJob.bind(store);
  store.stepProofJob = (opId: string, budget: number) => {
    const res = origStep(opId, budget);
    mono.now += 10_000;
    return res;
  };
  configure?.(store);
  const published: AdjudicationChange[] = [];
  const attempts: AdjudicationChange[] = [];
  const intents: ClaimIntent[] = [];
  let n = 0;
  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    leaseMs: 30_000,
    sliceBudget: 500,
    proofSliceMs: 1_000_000,
    publish: async (change) => {
      attempts.push(change);
      const fail = failPublishes.indexOf(change.kind);
      if (fail >= 0) {
        failPublishes.splice(fail, 1);
        throw new Error('owner unreachable');
      }
      published.push(change);
      // Publication of a stopped settlement makes its stop releasable on the same pass.
      if (change.kind === 'released') store.stops = [];
    },
    monotonic: () => mono.now,
    newIntent: () => {
      const intent = { claimId: `018f2780-0000-7000-8000-${String(++n).padStart(12, '0')}`, capability: Buffer.alloc(32, n) };
      intents.push(intent);
      return intent;
    },
    now: () => clock.now,
  });
  // A settlement makes its stop current in the database whether or not it is published.
  const settle = store.settleAdjudication.bind(store);
  store.settleAdjudication = async (params) => {
    const receipt = await settle(params);
    store.stops = [{ gameId: GAME, stopOperationId: OP }];
    return receipt;
  };
  return { clock, mono, store, published, attempts, intents, worker };
}

test('claims, proves in slices, settles at now, publishes, then releases the published stop', async () => {
  const { store, published, worker, clock } = harness();
  const pass = await worker.runPass();
  assert.deepEqual(pass, { settled: 1, released: 1, skipped: 0, failed: 0, pending: 0, more: false });
  assert.deepEqual(store.calls, ['create', 'step:0', 'step:500', 'step:500', 'step:500', 'cancel', 'evict']);
  assert.deepEqual(store.releaseQueries, [{ minAgeMs: 1_000, exclude: [] }], 'stops are released only after the grace period');
  assert.equal(store.claims.length, 1);
  assert.equal(store.claims[0]!.expectedGeneration, '0');
  assert.equal(store.claims[0]!.executorId, EXECUTOR);
  assert.equal(store.settles.length, 1);
  assert.equal(store.settles[0]!.resolutionAt, 1_040_000, 'resolution at the instant the proof finished');
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
  assert.deepEqual(store.releases, [{ gameId: GAME, releaseRequestId: stopReleaseRequestId(OP), at: clock.now, expectedStopOperationId: OP }]);
});

test('the lease is renewed before it can lapse during a long proof', async () => {
  const { store, worker } = harness((s) => {
    s.steps = ['active', 'active', 'active', 'active', 'ready'];
  });
  await worker.runPass();
  assert.ok(store.renewals.length >= 1, 'renewed at least once');
  for (const r of store.renewals) assert.equal(r.extensionMs, 30_000);
  assert.equal(store.settles.length, 1);
});

test('a proof slice yields at half the remaining lease and skips settlement if an indivisible unit returns after expiry', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  store.leaseUntil = clock.now + 1_000;
  let mono = 0;
  store.stepProofJob = (_op: string, budget: number, shouldYield?: () => boolean) => {
    if (budget === 0) return step('active');
    assert.ok(shouldYield);
    assert.equal(shouldYield(), false);
    mono = 500;
    assert.equal(shouldYield(), true);
    mono = 600;
    assert.equal(shouldYield(), true);
    assert.ok(clock.now < store.leaseUntil);
    clock.now = store.leaseUntil + 1;
    mono = 1_001;
    return step('ready');
  };
  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    leaseMs: 1_000,
    proofSliceMs: 10_000,
    publish: async () => {},
    monotonic: () => mono,
    now: () => clock.now,
  });
  try {
    const pass = await worker.runPass();
    assert.equal(pass.skipped, 1);
    assert.equal(pass.settled, 0);
    assert.equal(store.settles.length, 0);
  } finally {
    await worker.stop();
  }
});

test('a proof that exhausts its resource limit settles as unresolved', async () => {
  const { store, worker } = harness((s) => {
    s.steps = ['active', 'resource_limit'];
  });
  const pass = await worker.runPass();
  assert.equal(pass.settled, 1);
  assert.ok(store.calls.includes('unresolved'));
  assert.equal(store.settles.length, 1);
});

test('an operation claimed elsewhere is skipped without proving', async () => {
  const { store, published, worker } = harness((s) => {
    s.claimFailures = ['conflict'];
  });
  const pass = await worker.runPass();
  assert.deepEqual(pass, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });
  assert.deepEqual(store.calls, []);
  assert.deepEqual(published, []);
});

test('an uncertain claim reply is retried with the same intent, recovering the committed lease', async () => {
  const { store, intents, worker } = harness((s) => {
    s.claimFailures = ['network'];
  });
  const pass = await worker.runPass();
  assert.equal(pass.settled, 1);
  assert.equal(store.claims.length, 2);
  assert.equal(intents.length, 1);
  assert.equal(store.claims[0]!.intent, store.claims[1]!.intent);
});

test('a retained evaluation is settled as it was, without proving again', async () => {
  const { store, worker } = harness((s) => {
    s.retained = 1_000_123;
  });
  assert.equal((await worker.runPass()).settled, 1);
  assert.equal(store.settles[0]!.resolutionAt, 1_000_123);
  assert.deepEqual(store.calls.filter((c) => c === 'create' || c.startsWith('step')), [], 'the consumed job is not stepped');
});

test('a failed settlement publication is retried, and the stop waits for it', async () => {
  const { store, published, attempts, worker, mono } = harness(undefined, ['settled']);
  const first = await worker.runPass();
  assert.equal(first.settled, 1);
  assert.equal(first.released, 0, 'not released over an unpublished settlement');
  assert.deepEqual(store.releaseQueries.at(-1)!.exclude, [GAME], 'the blocked game is excluded before the page limit');
  assert.equal(worker.unpublishedCount, 1);
  assert.equal(published.length, 0);
  mono.now += 500;
  const second = await worker.runPass();
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
  assert.equal(second.released, 1);
  assert.equal(worker.unpublishedCount, 0);
  assert.equal(attempts.length, 3);
  assert.equal(store.releases.length, 1);
});

test('a failed release publication is retried on the next pass', async () => {
  const { published, worker, mono } = harness(undefined, ['released']);
  await worker.runPass();
  assert.deepEqual(published.map((c) => c.kind), ['settled']);
  assert.equal(worker.unpublishedCount, 1);
  mono.now += 500;
  await worker.runPass();
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
  assert.equal(worker.unpublishedCount, 0);
});

test('a claim lost during the proof cancels and drops the local job', async () => {
  const { store, worker } = harness((s) => {
    s.steps = ['active', 'active', 'active', 'active', 'ready'];
  });
  store.renewAdjudication = async () => {
    throw new AdjudicationConflictError('lease taken over');
  };
  const pass = await worker.runPass();
  assert.deepEqual(pass, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });
  assert.deepEqual(store.calls.slice(-2), ['cancel', 'evict']);
  assert.equal(store.settles.length, 0);
});

test('an uncertain settlement is retried with the same grant; a superseded one is skipped', async () => {
  const lost = harness((s) => {
    s.settleFailures = ['network'];
  });
  assert.equal((await lost.worker.runPass()).settled, 1);
  assert.equal(lost.store.settles.length, 2);
  assert.equal(lost.store.settles[0]!.grant, lost.store.settles[1]!.grant);
  assert.equal(lost.store.settles[0]!.resolutionAt, lost.store.settles[1]!.resolutionAt);

  const superseded = harness((s) => {
    s.settleFailures = ['conflict'];
  });
  const pass = await superseded.worker.runPass();
  assert.deepEqual(pass, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });
  assert.ok(superseded.store.calls.includes('evict'), 'the superseded job is dropped');
  assert.deepEqual(superseded.published, []);
});

test('a failed release is counted and retried on a later pass with the same request id', async () => {
  const { store, worker, clock, mono } = harness((s) => {
    s.claimable = [];
    s.stops = [{ gameId: GAME, stopOperationId: OP }];
    s.releaseFailures = 1;
  });
  assert.deepEqual(await worker.runPass(), { settled: 0, released: 0, skipped: 0, failed: 1, pending: 0, more: false });
  clock.now += 1_000; // the retry waits out its backoff
  mono.now += 1_000;
  assert.deepEqual(await worker.runPass(), { settled: 0, released: 1, skipped: 0, failed: 0, pending: 0, more: false });
  assert.equal(store.releases.length, 2);
  assert.equal(store.releases[0]!.releaseRequestId, store.releases[1]!.releaseRequestId);
});

test('a failed proof is counted and left for its lease to lapse', async () => {
  const { store, worker } = harness((s) => {
    s.steps = ['cancelled'];
  });
  const pass = await worker.runPass();
  assert.deepEqual(pass, { settled: 0, released: 0, skipped: 0, failed: 1, pending: 0, more: false });
  assert.equal(store.settles.length, 0);
});

test('stop() halts a proof at its next slice and waits for the pass', async () => {
  const { store, worker } = harness((s) => {
    s.steps = Array<JobStatus>(50).fill('active');
  });
  let stopping: Promise<void> | undefined;
  store.stopWhenStepping = () => {
    if (store.calls.filter((c) => c.startsWith('step:500')).length === 2) stopping ??= worker.stop();
  };
  worker.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await stopping;
  const slices = store.calls.filter((c) => c === 'step:500').length;
  assert.ok(slices <= 3, `stopped promptly after ${slices} slices`);
  assert.equal(store.settles.length, 0);
});

test('invalid options are refused', () => {
  const store = new FakeStore({ now: 0 });
  for (const bad of [
    { leaseMs: 0 },
    { leaseMs: 1 },
    { sliceBudget: -1 },
    { pollMs: 1.5 },
    { pageSize: Number.NaN },
    { releaseGraceMs: -1 },
    { releaseGraceMs: 0.5 },
    { concurrency: 0 },
    { concurrency: -1 },
    { concurrency: 1.5 },
    { concurrency: 101 },
    { concurrency: Number.NaN },
    { maxHeldProofs: 0 },
    { maxHeldProofs: -1 },
    { maxHeldProofs: 1.5 },
    { maxHeldProofs: 101 },
    { maxHeldProofs: Number.NaN },
  ]) {
    assert.throws(() => new AdjudicationWorker({ store, executorId: EXECUTOR, publish: async () => {}, ...bad }), RangeError);
  }
});

test('an exhausted proof is escalated while a tier remains, and only then concluded', async () => {
  const { store, worker } = harness((s) => {
    s.tiers = 2;
    s.steps = ['resource_limit', 'resource_limit', 'resource_limit'];
  });
  const pass = await worker.runPass();
  assert.equal(pass.settled, 1);
  const order = store.calls.filter((c) => c === 'escalate' || c === 'unresolved');
  assert.deepEqual(order, ['escalate', 'escalate', 'escalate', 'unresolved']);
});

test('one long proof yields to other operations and resumes on the next pass with its claim', async () => {
  const OTHER_GAME = '018f2780-0000-7000-8000-0000000000a1';
  const OTHER_OP = '018f2780-0000-7000-8000-0000000000a2';
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  let mono = 0;
  // The first operation's proof needs many slices; the second's is immediate.
  const remaining = new Map<string, number>([[OP, 6], [OTHER_OP, 0]]);
  store.claimable = [
    { gameId: GAME, operationId: OP, generation: '0' },
    { gameId: OTHER_GAME, operationId: OTHER_OP, generation: '0' },
  ];
  store.stepProofJob = (operationId: string, budget: number) => {
    store.calls.push(`step:${operationId === OP ? 'long' : 'short'}:${budget}`);
    mono += 100;
    if (budget === 0) return step('active');
    const left = remaining.get(operationId)!;
    remaining.set(operationId, Math.max(0, left - 1));
    return step(left > 0 ? 'active' : 'ready');
  };
  const claimFor = store.claimAdjudication.bind(store);
  store.claimAdjudication = async (params) => {
    const grant = await claimFor(params);
    return params.operationId === OP ? grant : new AdjudicationClaimGrant({
      gameId: OTHER_GAME, operationId: OTHER_OP, claimId: CLAIM, executorId: EXECUTOR, generation: '1',
      leaseUntil: grant.leaseUntil, capability: Buffer.alloc(32, 9),
    });
  };
  const settled: string[] = [];
  const settle = store.settleAdjudication.bind(store);
  store.settleAdjudication = async (params) => {
    settled.push(params.operationId);
    return settle(params);
  };
  const worker = new AdjudicationWorker({
    store, executorId: EXECUTOR, leaseMs: 30_000, sliceBudget: 500, proofSliceMs: 250,
    publish: async () => {}, now: () => clock.now, monotonic: () => mono,
  });
  const first = await worker.runPass();
  assert.deepEqual(settled, [OTHER_OP], 'the short proof settles while the long one waits');
  assert.equal(first.pending, 1);
  assert.equal(first.more, true);
  assert.equal(store.claims.filter((c) => c.operationId === OP).length, 1);
  for (let i = 0; i < 10 && settled.length < 2; i++) await worker.runPass();
  assert.deepEqual(settled, [OTHER_OP, OP], 'the long proof finishes on later passes');
  assert.equal(store.claims.filter((c) => c.operationId === OP).length, 1, 'resumed with its claim, never re-claimed');
  assert.equal((await worker.runPass()).pending, 0);
});

test('a settlement that stops the clocks is released right after its notice, without the grace wait', async () => {
  const { store, published, worker } = harness((s) => { s.completion = 'stopped'; });
  // The sweep would not see a settlement this young yet.
  store.listReleasableStops = async () => [];
  const pass = await worker.runPass();
  assert.deepEqual(pass, { settled: 1, released: 1, skipped: 0, failed: 0, pending: 0, more: false });
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
  assert.equal(store.releases.length, 1);
  assert.equal(store.releases[0]!.releaseRequestId, stopReleaseRequestId(OP), 'same request id the sweep would use');
});

test('a terminal settlement is not released', async () => {
  const { store, published, worker } = harness((s) => { s.completion = 'terminal'; s.stops = []; });
  store.settleAdjudication = (async (params: SettleAdjudicationParams) => {
    store.settles.push(params);
    return { gameId: GAME, operationId: OP, startedSeq: 3, finalSeq: 5, eventCount: 2, completedAt: params.resolutionAt,
      resolvedEvent: { clockCompletion: { kind: 'terminal' } } } as unknown as AdjudicationSettlementReceipt;
  });
  const pass = await worker.runPass();
  assert.equal(pass.released, 0);
  assert.deepEqual(store.releases, []);
  assert.deepEqual(published.map((c) => c.kind), ['settled']);
});

test('no immediate release over an undelivered notice; the sweep releases after it is delivered', async () => {
  const { store, published, worker, mono } = harness((s) => { s.completion = 'stopped'; }, ['settled']);
  const first = await worker.runPass();
  assert.equal(first.released, 0);
  assert.deepEqual(store.releases, [], 'players must hear of the settlement first');
  mono.now += 500;
  const second = await worker.runPass();
  assert.equal(second.released, 1);
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
});

test('a failed immediate release is retried after its backoff', async () => {
  const { store, published, worker, mono } = harness((s) => { s.completion = 'stopped'; s.releaseFailures = 1; });
  const first = await worker.runPass();
  assert.equal(first.settled, 1);
  assert.equal(first.released, 0);
  mono.now += 1_000;
  const second = await worker.runPass();
  assert.equal(second.released, 1);
  assert.deepEqual(store.releases.map((r) => r.releaseRequestId), [stopReleaseRequestId(OP), stopReleaseRequestId(OP)]);
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
});

test('a release whose COMMIT reply is lost twice is recovered by exact stop though discovery lost it, once through FIFO', async () => {
  const { store, published, worker, clock, mono } = harness((s) => { s.completion = 'stopped'; s.releaseLostReplies = 2; });
  assert.equal((await worker.runPass()).settled, 1); // immediate release: reply lost, stop gone from discovery
  assert.deepEqual(store.stops, []);
  for (let i = 0; i < 3; i++) {
    await worker.runPass();
    assert.equal(store.releases.length, 1, 'no hot loop: nothing is due before the backoff');
  }
  clock.now += 1_000;
  mono.now += 1_000;
  assert.equal((await worker.runPass()).released, 0); // second lost reply
  assert.equal(published.filter((c) => c.kind === 'released').length, 0);
  clock.now += 2_000;
  mono.now += 2_000;
  assert.equal((await worker.runPass()).released, 1);
  clock.now += 60_000;
  mono.now += 60_000;
  await worker.runPass();
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
  assert.equal(store.releases.length, 3);
  assert.ok(store.releases.every((r) => r.expectedStopOperationId === OP && r.releaseRequestId === stopReleaseRequestId(OP)));
  assert.ok(new Set(store.releases.map((r) => r.at)).size > 1, 'each retry carries a fresh at');
});

test('a swept release whose COMMIT reply is lost is recovered after discovery drops the stop', async () => {
  const { store, published, worker, mono } = harness((s) => { s.claimable = []; s.stops = [{ gameId: GAME, stopOperationId: OP }]; s.releaseLostReplies = 1; });
  assert.equal((await worker.runPass()).failed, 1);
  assert.deepEqual(store.stops, []);
  mono.now += 1_000;
  assert.equal((await worker.runPass()).released, 1);
  await worker.runPass();
  assert.deepEqual(published.map((c) => c.kind), ['released']);
  assert.equal(store.releases.length, 2);
});

test('a definitive release conflict abandons that attempt only', async () => {
  const { store, worker, clock } = harness((s) => { s.claimable = []; s.stops = [{ gameId: GAME, stopOperationId: OP }]; });
  const original = store.releaseClocks.bind(store);
  let conflicts = 1;
  store.releaseClocks = async (p) => {
    if (conflicts-- > 0) throw new AdjudicationConflictError('stale stop');
    return original(p);
  };
  assert.equal((await worker.runPass()).failed, 1);
  clock.now += 1_000;
  assert.equal((await worker.runPass()).released, 1, 'the same valid stop proceeds after the abandoned attempt');
});

test('an uncertain immediate release survives stop/start and failed release publication before a newer settlement notice can publish', async () => {
  const OP_2 = '018f2780-0000-7000-8000-000000000012';
  const { store, published, worker, clock, mono } = harness(
    (s) => {
      s.completion = 'stopped';
      s.releaseLostReplies = 1;
    },
    ['released'],
  );
  const describePublished = () =>
    published.map((c) =>
      c.kind === 'settled'
        ? `settled:${c.receipt.operationId}`
        : `released:${c.receipt.releaseRequestId}`,
    );

  try {
    const first = await worker.runPass();
    assert.equal(first.settled, 1);
    assert.equal(first.released, 0);
    assert.deepEqual(describePublished(), [`settled:${OP}`]);
    assert.deepEqual(store.stops, []);

    store.claimable = [{ gameId: GAME, operationId: OP_2, generation: '2' }];
    store.completion = 'terminal';
    store.stepProofJob = () => step('ready');

    const second = await worker.runPass();
    store.stops = [];
    assert.equal(second.settled, 1);
    assert.deepEqual(describePublished(), [`settled:${OP}`]);

    await worker.stop();
    mock.timers.enable({ apis: ['setTimeout'] });
    worker.start();

    clock.now += 1_000;
    mono.now += 1_000;
    const third = await worker.runPass();
    assert.equal(third.released, 1);
    assert.deepEqual(describePublished(), [`settled:${OP}`]);

    mono.now += 500;
    await worker.runPass();
    assert.deepEqual(describePublished(), [
      `settled:${OP}`,
      `released:${stopReleaseRequestId(OP)}`,
      `settled:${OP_2}`,
    ]);
  } finally {
    try {
      await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('release sweep with pageSize 1 excludes a backed-off game before the SQL limit so the next game releases immediately', async () => {
  const GAME_2 = '018f2780-0000-7000-8000-000000000011';
  const OP_2 = '018f2780-0000-7000-8000-000000000012';
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  store.claimable = [];
  store.stops = [
    { gameId: GAME, stopOperationId: OP },
    { gameId: GAME_2, stopOperationId: OP_2 },
  ];
  store.releaseFailures = 1;
  store.listReleasableStops = async (limit, minAgeMs, exclude) => {
    store.releaseQueries.push({ minAgeMs, exclude: [...exclude] });
    return store.stops.filter((s) => !exclude.includes(s.gameId)).slice(0, limit);
  };
  const published: AdjudicationChange[] = [];
  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    pageSize: 1,
    publish: async (change) => {
      published.push(change);
    },
    now: () => clock.now,
  });

  const first = await worker.runPass();
  assert.equal(first.failed, 1);
  assert.equal(first.released, 0);

  const second = await worker.runPass();
  assert.equal(second.failed, 0);
  assert.equal(second.released, 1);
  assert.deepEqual(store.releaseQueries, [
    { minAgeMs: 1_000, exclude: [] },
    { minAgeMs: 1_000, exclude: [GAME] },
  ]);
  assert.deepEqual(store.releases.map((r) => r.gameId), [GAME, GAME_2]);
  assert.deepEqual(published.map((c) => c.gameId), [GAME_2]);
});

test('release sweep with pageSize 1 rotates due pending retries so a repeatedly failing stop moves to tail behind other due retries', async () => {
  const GAME_A = GAME;
  const OP_A = OP;
  const GAME_B = '018f2780-0000-7000-8000-000000000011';
  const OP_B = '018f2780-0000-7000-8000-000000000012';
  const clock = { now: 1_000_000 };
  let mono = 0;
  const store = new FakeStore(clock);
  store.claimable = [];
  store.stops = [
    { gameId: GAME_A, stopOperationId: OP_A },
    { gameId: GAME_B, stopOperationId: OP_B },
  ];
  store.listReleasableStops = async (limit, minAgeMs, exclude) => {
    store.releaseQueries.push({ minAgeMs, exclude: [...exclude] });
    return store.stops.filter((s) => !exclude.includes(s.gameId)).slice(0, limit);
  };
  const origReleaseClocks = store.releaseClocks.bind(store);
  const attempts: string[] = [];
  let bFailedOnce = false;
  store.releaseClocks = async (params) => {
    attempts.push(params.gameId);
    if (params.gameId === GAME_A) {
      store.releases.push(params);
      throw new Error('database unreachable');
    }
    if (!bFailedOnce) {
      bFailedOnce = true;
      store.releases.push(params);
      throw new Error('database unreachable');
    }
    return origReleaseClocks(params);
  };
  const published: AdjudicationChange[] = [];
  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    pageSize: 1,
    publish: async (change) => {
      published.push(change);
    },
    monotonic: () => mono,
    now: () => clock.now,
  });

  const pass1 = await worker.runPass();
  assert.equal(pass1.failed, 1);
  assert.equal(pass1.released, 0);

  const pass2 = await worker.runPass();
  assert.equal(pass2.failed, 1);
  assert.equal(pass2.released, 0);

  clock.now += 1_000;
  mono += 1_000;
  const pass3 = await worker.runPass();
  assert.equal(pass3.failed, 1);
  assert.equal(pass3.released, 0);

  clock.now += 30_000;
  mono += 30_000;
  const pass4 = await worker.runPass();
  assert.equal(pass4.failed, 0);
  assert.equal(pass4.released, 1);

  assert.deepEqual(attempts, [GAME_A, GAME_B, GAME_A, GAME_B]);
  assert.deepEqual(store.releases.map((r) => r.gameId), [GAME_A, GAME_B, GAME_A, GAME_B]);
  assert.deepEqual(published.map((c) => ({ gameId: c.gameId, kind: c.kind })), [
    { gameId: GAME_B, kind: 'released' },
  ]);
});

async function pumpUntil(predicate: () => boolean, maxFlushes = 20): Promise<boolean> {
  for (let i = 0; i < maxFlushes; i++) {
    if (predicate()) return true;
    await yieldToLoop();
  }
  return predicate();
}

test('manual runPass schedules background lease renewal before expiry and stop cancels further renewals', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const originalLeaseUntil = Date.now() + 1_000;
    store.leaseUntil = originalLeaseUntil;
    let mono = 0;
    store.stepProofJob = (_op: string, budget: number) => {
      if (budget > 0) mono += 1;
      return step('active');
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    const pass = await worker.runPass();
    assert.equal(pass.pending, 1);
    assert.equal(store.renewals.length, 0);

    mock.timers.tick(600);
    await pumpUntil(() => store.renewals.length === 1);
    assert.equal(store.renewals.length, 1);
    assert.equal(store.renewals[0]!.grant.operationId, OP);
    assert.ok(Date.now() < originalLeaseUntil);

    await worker.stop();
    mock.timers.tick(1_000);
    await pumpUntil(() => store.renewals.length > 1, 5);
    assert.equal(store.renewals.length, 1);
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('scheduled worker bounds next pass delay by held lease when pollMs >= leaseMs, progressing without expired lease or restart', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    store.leaseUntil = Date.now() + 10_000;
    store.enforceLease = true;
    let mono = 0;
    let slice = 0;
    store.stepProofJob = (_op: string, budget: number) => {
      store.calls.push(`step:${budget}`);
      if (store.enforceLease && Date.now() >= store.leaseUntil) {
        throw new AdjudicationConflictError('lease expired before step');
      }
      if (budget === 0) return step('active');
      mono += 100;
      slice += 1;
      return step(slice >= 2 ? 'ready' : 'active');
    };
    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 20_000, // pollMs >= leaseMs
      sliceBudget: 500,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => mono,
      now: () => Date.now(),
    });

    worker.start();
    // Fire initial scheduled pass (delay 0)
    mock.timers.tick(0);
    await pumpUntil(() => slice >= 1);
    assert.equal(slice, 1, 'first slice executed');

    // In fixed worker, nextDelay is 0 (progress was made with pending work), so ticking 0 fires pass 2
    mock.timers.tick(0);
    await pumpUntil(() => store.settles.length >= 1);
    assert.equal(store.settles.length, 1, 'pass 2 settled prompt proof');
    assert.equal(store.claims.length, 1, 'resumed with existing claim without reclaim');
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('error backoff with held leases renews leases before delay and bounds backoff by held lease safe window', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    store.leaseUntil = Date.now() + 10_000;
    let mono = 0;
    store.stepProofJob = () => {
      mono += 100;
      return step('active');
    };
    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 10_000,
      maxBackoffMs: 30_000,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    // Pass 1: admits job, status pending
    const pass1 = await worker.runPass();
    assert.equal(pass1.pending, 1);

    // Advance mock time so lease renewal becomes due (remaining 4000 <= 5000)
    mock.timers.tick(6_000);

    // Make listReleasableStops fail to simulate pass failure in tick
    store.listReleasableStops = async () => {
      throw new Error('transient database error');
    };

    worker.start();
    // Fire pass from tick
    mock.timers.tick(0);
    await pumpUntil(() => store.renewals.length >= 1);
    assert.ok(store.renewals.length >= 1, 'held lease was renewed before backoff delay');
    assert.equal(store.renewals[0]!.extensionMs, 10_000);
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('per-game notice FIFO queue preserves strict order across failures and new notices, drains sequentially, and blocks release until empty', async () => {
  const clock = { now: 1_000_000 };
  let mono = 0;
  const store = new FakeStore(clock);
  store.completion = 'stopped';
  const GAME1 = '018f2780-0000-7000-8000-000000000001';
  const GAME2 = '018f2780-0000-7000-8000-000000000002';
  const OP1_OLD = '018f2780-0000-7000-8000-000000000003';
  const OP1_NEW = '018f2780-0000-7000-8000-000000000004';
  const OP2 = '018f2780-0000-7000-8000-000000000005';

  // Step 1: GAME1 has an older stop ready to release, no claimable jobs yet
  store.stops = [{ gameId: GAME1, stopOperationId: OP1_OLD }];
  store.claimable = [];

  const published: AdjudicationChange[] = [];
  let failGame1 = true;
  let activeDrainsGame1 = 0;
  let maxActiveDrainsGame1 = 0;

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    publish: async (change) => {
      if (change.gameId === GAME1) {
        activeDrainsGame1 += 1;
        if (activeDrainsGame1 > maxActiveDrainsGame1) maxActiveDrainsGame1 = activeDrainsGame1;
        await yieldToLoop();
        activeDrainsGame1 -= 1;
        if (failGame1) {
          throw new Error('Game 1 publish network timeout');
        }
      }
      published.push(change);
    },
    monotonic: () => mono,
    now: () => clock.now,
    concurrency: 1,
  });

  // Pass 1: sweep attempts to release OP1_OLD. release succeeds in store, but publish fails!
  const pass1 = await worker.runPass();
  assert.equal(pass1.released, 1);
  assert.equal(worker.unpublishedCount, 1);
  assert.equal(published.length, 0);

  // Step 2: OP1_NEW and OP2 are now claimable
  store.claimable = [
    { gameId: GAME1, operationId: OP1_NEW, generation: '0' },
    { gameId: GAME2, operationId: OP2, generation: '0' },
  ];
  const settle = store.settleAdjudication.bind(store);
  store.settleAdjudication = async (params) => {
    const receipt = await settle(params);
    store.stops.push({ gameId: params.gameId, stopOperationId: params.operationId });
    return receipt;
  };

  // Pass 2: OP1_NEW settles, its notice queues behind OP1_OLD; immediate release is blocked.
  // Meanwhile GAME2 settles and releases immediately!
  const pass2 = await worker.runPass();
  assert.equal(pass2.settled, 2);
  assert.equal(pass2.released, 1); // GAME2 only!
  assert.equal(worker.unpublishedCount, 2); // older RELEASE + newer SETTLED for GAME1
  assert.deepEqual(published.map((c) => ({ gameId: c.gameId, kind: c.kind })), [
    { gameId: GAME2, kind: 'settled' },
    { gameId: GAME2, kind: 'released' },
  ]);

  // Step 3: Restore delivery for GAME1 and advance monotonic clock past backoff
  failGame1 = false;
  mono += 500;
  // Pass 3: flush drains GAME1's older RELEASE first, then SETTLED second!
  // Then sweep releases OP1_NEW!
  const pass3 = await worker.runPass();
  assert.equal(pass3.released, 1);
  assert.equal(worker.unpublishedCount, 0);

  // Strict order for GAME1: older release, then settled, then newer release
  const game1Events = published.filter((c) => c.gameId === GAME1);
  assert.deepEqual(game1Events.map((c) => c.kind), ['released', 'settled', 'released']);
  assert.equal(maxActiveDrainsGame1, 1, 'single drain ownership enforced with no simultaneous drains');
});

test('controller capacity 100 includes #inFlight: claims at most free capacity, reserves slots during concurrent admission, and handles >100 long jobs without overclaiming', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  let mono = 0;

  const totalJobs = 105;
  const allOps: Array<{ gameId: string; operationId: string; generation: string }> = [];
  for (let i = 1; i <= totalJobs; i++) {
    const hex = String(i).padStart(12, '0');
    allOps.push({
      gameId: `018f2780-0000-7000-8000-${hex}`,
      operationId: `018f2780-0000-7000-9000-${hex}`,
      generation: '0',
    });
  }
  store.claimable = [...allOps];

  store.stepProofJob = () => {
    mono += 100;
    return step('active');
  };

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    maxHeldProofs: 100,
    pageSize: 105,
    proofSliceMs: 50,
    publish: async () => {},
    monotonic: () => mono,
    now: () => clock.now,
  });

  // Pass 1: claims at most 100 jobs up to capacity
  const pass1 = await worker.runPass();
  assert.equal(pass1.pending, 100);
  assert.equal(store.claims.length, 100, 'claimed exactly 100 jobs up to capacity');
  assert.equal(pass1.more, true, 'more work waiting');

  // Pass 2: all 100 jobs held inFlight, free capacity is 0
  const pass2 = await worker.runPass();
  assert.equal(pass2.pending, 100);
  assert.equal(store.claims.length, 100, 'no new claims while capacity is full');
  assert.equal(pass2.more, true, 'paging more is true with zero free capacity');

  // 5 jobs finish and settle
  let settledCount = 0;
  store.stepProofJob = () => {
    mono += 100;
    settledCount += 1;
    if (settledCount <= 5) return step('ready');
    return step('active');
  };

  // Pass 3: 5 jobs settle, freeing 5 slots; the remaining 5 waiting jobs are admitted
  const pass3 = await worker.runPass();
  assert.equal(pass3.settled, 5);
  assert.equal(store.claims.length, 105, 'remaining 5 jobs admitted after slots freed');
});

test('concurrency overlaps operations, enforces configured ceiling, and concurrency 1 preserves strict held then fresh order', async () => {
  // Part A: Operations actually overlap
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.stepProofJob = () => step('ready');
    const OP1 = '018f2780-0000-7000-8000-0000000000c1';
    const OP2 = '018f2780-0000-7000-8000-0000000000c2';
    store.claimable = [
      { gameId: GAME, operationId: OP1, generation: '0' },
      { gameId: GAME, operationId: OP2, generation: '0' },
    ];

    let op1Started = false;
    let op2StartedWhileOp1Running = false;
    let resolveOp1 = (): void => {};
    const op1Barrier = new Promise<void>((resolve) => {
      resolveOp1 = resolve;
    });

    const origClaim = store.claimAdjudication.bind(store);
    store.claimAdjudication = async (params) => {
      if (params.operationId === OP1) {
        op1Started = true;
        await op1Barrier;
      } else if (params.operationId === OP2) {
        if (op1Started) op2StartedWhileOp1Running = true;
        resolveOp1();
      }
      return origClaim(params);
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      concurrency: 2,
      publish: async () => {},
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(pass.settled, 2);
    assert.equal(op2StartedWhileOp1Running, true, 'OP1 and OP2 executed concurrently (overlapping)');
  }

  // Part B: Ceiling enforced
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    const ops = ['01', '02', '03', '04'].map((id) => ({
      gameId: GAME,
      operationId: `018f2780-0000-7000-8000-${id.padStart(12, '0')}`,
      generation: '0',
    }));
    store.claimable = [...ops];

    let running = 0;
    let maxRunning = 0;
    const origClaim = store.claimAdjudication.bind(store);
    store.claimAdjudication = async (params) => {
      running += 1;
      if (running > maxRunning) maxRunning = running;
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return origClaim(params);
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      concurrency: 2,
      publish: async () => {},
      now: () => clock.now,
    });

    await worker.runPass();
    assert.equal(maxRunning, 2, 'concurrency ceiling strictly enforced');
  }

  // Part C: Concurrency 1 preserves strict held then fresh order
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    const HELD1 = '018f2780-0000-7000-8000-000000000010';
    const FRESH1 = '018f2780-0000-7000-8000-000000000020';
    const executionOrder: string[] = [];
    let mono = 0;

    // Pass 1: HELD1 is claimed and stepped once, returns active to stay held
    store.claimable = [{ gameId: GAME, operationId: HELD1, generation: '0' }];
    store.stepProofJob = (op: string, budget: number) => {
      executionOrder.push(op);
      if (budget > 0) mono += 100;
      return step('active');
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      concurrency: 1,
      proofSliceMs: 50,
      monotonic: () => mono,
      publish: async () => {},
      now: () => clock.now,
    });

    const pass1 = await worker.runPass();
    assert.equal(pass1.pending, 1);
    assert.deepEqual(executionOrder, [HELD1, HELD1]);

    // Pass 2: FRESH1 is now waiting in claimable; both finish with ready
    executionOrder.length = 0;
    store.claimable = [{ gameId: GAME, operationId: FRESH1, generation: '0' }];
    store.stepProofJob = (op: string) => {
      executionOrder.push(op);
      return step('ready');
    };

    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 2);
    assert.equal(executionOrder[0], HELD1, 'held operation executed first');
    assert.equal(executionOrder.includes(FRESH1), true, 'fresh operation executed after held');
  }
});

test('held slices create proof job exactly once, retain progress across slices, clean up on lost lease, and initialize fresh on new claim', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  const OP_GEN = '018f2780-0000-7000-8000-000000000050';
  store.claimable = [{ gameId: GAME, operationId: OP_GEN, generation: '0' }];
  let mono = 0;
  let remainingSlices = 2;

  store.stepProofJob = () => {
    mono += 100;
    if (remainingSlices > 0) {
      remainingSlices -= 1;
      return step('active');
    }
    return step('ready');
  };

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    proofSliceMs: 50,
    publish: async () => {},
    monotonic: () => mono,
    now: () => clock.now,
  });

  // Pass 1: creates job, runs slice 1 -> pending
  const p1 = await worker.runPass();
  assert.equal(p1.pending, 1);

  // Pass 2: resumes held job, runs slice 2 -> pending
  const p2 = await worker.runPass();
  assert.equal(p2.pending, 1);

  // Create must have been called EXACTLY ONCE for OP_GEN across slices 1 and 2
  const createsBefore = store.calls.filter((c) => c === `create:${OP_GEN}`).length;
  assert.equal(createsBefore, 1, 'proof job created exactly once for the held grant across slices');

  // Force renewal due and make renew throw conflict
  clock.now += 25_000;
  const cancelBefore = store.calls.filter((c) => c === 'cancel').length;
  const evictBefore = store.calls.filter((c) => c === 'evict').length;

  store.renewAdjudication = async () => {
    throw new AdjudicationConflictError('lost lease to rival');
  };
  // Pass 3: conflict drops job and evicts
  const p3 = await worker.runPass();
  assert.equal(p3.pending, 0);
  assert.equal(store.calls.filter((c) => c === 'cancel').length - cancelBefore, 1);
  assert.equal(store.calls.filter((c) => c === 'evict').length - evictBefore, 1);

  // Re-claim at genuine fresh generation '2'
  store.renewAdjudication = async (params) =>
    store.grant(clock.now + params.extensionMs, params.grant.gameId, params.grant.operationId, '3');
  store.claimable = [{ gameId: GAME, operationId: OP_GEN, generation: '2' }];
  remainingSlices = 0;

  const createsPreFresh = store.calls.filter((c) => c === `create:${OP_GEN}`).length;
  // Pass 4: fresh generation initializes fresh
  const p4 = await worker.runPass();
  assert.equal(p4.settled, 1);
  assert.equal(store.calls.filter((c) => c === `create:${OP_GEN}`).length - createsPreFresh, 1, 'fresh generation initializes fresh');
});

test('coordinated renewal renews held jobs while waiting behind a slow lane, preserving progress under strict short leases', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_A = '018f2780-0000-7000-8000-0000000000a1';
    const JOB_B = '018f2780-0000-7000-8000-0000000000a2';
    store.leaseUntil = Date.now() + 1_000;
    store.enforceLease = true;

    store.claimable = [
      { gameId: GAME, operationId: JOB_A, generation: '0' },
      { gameId: GAME, operationId: JOB_B, generation: '0' },
    ];
    let mono = 0;
    store.stepProofJob = (_op: string, budget: number) => {
      if (budget > 0) mono += 1;
      return step('active');
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      concurrency: 1,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    // Pass 1: claims both jobs, leaves both pending in #inFlight
    const pass1 = await worker.runPass();
    assert.equal(pass1.pending, 2);

    // Pass 2: Lane 0 picks JOB_A. While stepping JOB_A, time advances by 600ms.
    // JOB_B is waiting behind JOB_A, and its remaining lease is 400ms <= 500ms.
    // The renewal timer fires and renews JOB_B!
    let slowDone = false;
    store.stepProofJob = (op: string) => {
      if (op === JOB_A && !slowDone) {
        slowDone = true;
        mock.timers.tick(600);
      }
      return step('ready');
    };

    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 2, 'both jobs settled without lease expiry');
    assert.ok(store.renewals.some((r) => r.grant.operationId === JOB_B), 'JOB_B was renewed while waiting behind JOB_A');
  } finally {
    try {
      mock.timers.reset();
    } catch {
      /* ignore */
    }
  }
});

test('stop() awaits in-flight renewal IO, and no further renewal or step happens after stop resolves', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_A = '018f2780-0000-7000-8000-0000000000a1';
    const JOB_B = '018f2780-0000-7000-8000-0000000000a2';
    store.leaseUntil = Date.now() + 10_000;
    let mono = 0;
    let stepsAfterStop = 0;
    let stopResolved = false;

    store.claimable = [
      { gameId: GAME, operationId: JOB_A, generation: '0' },
      { gameId: GAME, operationId: JOB_B, generation: '0' },
    ];
    store.stepProofJob = (_op: string, budget: number) => {
      if (stopResolved) stepsAfterStop += 1;
      if (budget > 0) mono += 100;
      return step('active');
    };

    let resolveRenewalIO!: () => void;
    const renewalBarrier = new Promise<void>((resolve) => {
      resolveRenewalIO = resolve;
    });
    let renewalInitiated = false;

    store.renewAdjudication = async (params) => {
      if (params.grant.operationId === JOB_B) {
        renewalInitiated = true;
        await renewalBarrier;
      }
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, '2');
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      concurrency: 1,
      proofSliceMs: 1,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    // Start worker scheduled loop
    worker.start();
    // Fire pass 1 at delay 0: admits both jobs, leaves both pending in #inFlight
    mock.timers.tick(0);
    await pumpUntil(() => store.calls.filter((c) => c === 'step:0').length >= 2);

    // In pass 2: Lane 0 picks JOB_A. While stepping JOB_A, clock advances by 6000ms.
    // That fires the renewal timer, which initiates renewal for JOB_B and pauses on renewalBarrier.
    // JOB_A returns active so Lane 0 yields.
    store.stepProofJob = (op: string) => {
      if (stopResolved) stepsAfterStop += 1;
      if (op === JOB_A) {
        mock.timers.tick(6_000);
      }
      return step('active');
    };

    // Trigger pass 2
    mock.timers.tick(0);
    await pumpUntil(() => renewalInitiated);
    assert.equal(renewalInitiated, true, 'background renewal IO started for JOB_B');

    // While JOB_B's renewal IO is in flight, call stop()
    const stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });

    // Bounded pump: verify stop() does NOT resolve while renewal IO is in flight
    await pumpUntil(() => stopResolved, 5);
    assert.equal(stopResolved, false, 'stop() must not resolve while renewal IO is in flight');

    // Release deferred renewal IO
    resolveRenewalIO();
    await stopPromise;
    assert.equal(stopResolved, true, 'stop() resolved after renewal IO finished');

    // No further step or renewal after stop
    mock.timers.tick(10_000);
    await pumpUntil(() => stepsAfterStop > 0, 5);
    assert.equal(stepsAfterStop, 0, 'no proof steps executed after stop resolved');
    assert.equal(store.calls.filter((c) => c === 'cancel').length, 2, 'all held jobs cancelled on stop');
    assert.equal(store.calls.filter((c) => c === 'evict').length, 2, 'all held jobs evicted on stop');
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('background conflict cleanup drops held job and waiting lane skips without recreating it', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_A = '018f2780-0000-7000-8000-0000000000a1';
    const JOB_B = '018f2780-0000-7000-8000-0000000000a2';
    store.leaseUntil = Date.now() + 10_000;

    store.claimable = [
      { gameId: GAME, operationId: JOB_A, generation: '0' },
      { gameId: GAME, operationId: JOB_B, generation: '0' },
    ];
    let mono = 0;
    store.stepProofJob = (_op: string, budget: number) => {
      if (budget > 0) mono += 1;
      return step('active');
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      concurrency: 1,
      proofSliceMs: 1,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    // Pass 1: claims both jobs, leaves both pending in #inFlight
    const pass1 = await worker.runPass();
    assert.equal(pass1.pending, 2);

    // Pass 2: Lane 0 picks JOB_A. While stepping JOB_A, clock advances by 6000ms.
    // JOB_B is waiting behind JOB_A, renewal timer fires for JOB_B.
    // For JOB_B, renewal throws AdjudicationConflictError!
    store.renewAdjudication = async (params) => {
      if (params.grant.operationId === JOB_B) {
        throw new AdjudicationConflictError('lost lease to competitor');
      }
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, '2');
    };

    let steppedBInPass2 = false;
    store.stepProofJob = (op: string) => {
      if (op === JOB_A) {
        mock.timers.tick(6_000);
      }
      if (op === JOB_B) {
        steppedBInPass2 = true;
      }
      return step('ready');
    };

    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 1, 'only JOB_A settled');
    assert.equal(pass2.skipped, 1, 'JOB_B skipped due to conflict drop');
    assert.equal(steppedBInPass2, false, 'JOB_B was not stepped after conflict cleanup');
    assert.equal(pass2.pending, 0, 'no jobs left in flight');
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('stalled renewal on one held job does not block renewals or subsequent cycles of other held jobs', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  let resolveJobA!: () => void;
  const jobABarrier = new Promise<void>((res) => {
    resolveJobA = res;
  });
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_A = '018f2780-0000-7000-8000-0000000000a1';
    const JOB_B = '018f2780-0000-7000-8000-0000000000a2';
    store.leaseUntil = Date.now() + 10_000;
    let mono = 0;

    store.claimable = [
      { gameId: GAME, operationId: JOB_A, generation: '0' },
      { gameId: GAME, operationId: JOB_B, generation: '0' },
    ];
    store.stepProofJob = (_op: string, budget: number) => {
      store.calls.push(`step:${budget}`);
      if (budget > 0) mono += 100;
      return step('active');
    };

    let jobARenewCalls = 0;
    let jobBRenewCalls = 0;
    const jobBRenewTimes: Array<{ at: number; leaseUntil: number }> = [];

    store.renewAdjudication = async (params) => {
      if (params.grant.operationId === JOB_A) {
        jobARenewCalls += 1;
        await jobABarrier;
        return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, '2');
      }
      // Enforce that JOB_B renewal strictly starts before its existing lease expires
      assert.ok(
        Date.now() < params.grant.leaseUntil.getTime(),
        `JOB_B renewed strictly before lease expired (now=${Date.now()} < leaseUntil=${params.grant.leaseUntil.getTime()})`,
      );
      jobBRenewCalls += 1;
      jobBRenewTimes.push({ at: Date.now(), leaseUntil: params.grant.leaseUntil.getTime() });
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, String(jobBRenewCalls + 1));
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      concurrency: 1,
      proofSliceMs: 1,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    worker.start();
    // Fire pass 1 at delay 0: admits both jobs, leaves both pending in #inFlight
    mock.timers.tick(0);
    await pumpUntil(() => store.claims.length >= 2);

    // Advance mock clock across 25000ms (>2 full lease intervals of 10000ms) in <=2500ms increments
    // with bounded real event-loop flushing between each, while JOB_A's single renewal remains deferred.
    for (let elapsed = 0; elapsed < 25_000; elapsed += 2_500) {
      mock.timers.tick(2_500);
      await pumpUntil(() => false, 1);
    }

    // Assert multiple timely B renewals completed strictly before expiry, while A remained stalled
    assert.equal(jobARenewCalls, 1, 'only one renewal initiated for stalled JOB_A');
    assert.ok(jobBRenewCalls >= 3, `multiple timely B renewals completed (actual: ${jobBRenewCalls})`);
    assert.ok(jobBRenewTimes.length >= 3, 'recorded multiple timely B renewals');
    for (const record of jobBRenewTimes) {
      assert.ok(
        record.at < record.leaseUntil,
        `renewal at ${record.at} was strictly before lease deadline ${record.leaseUntil}`,
      );
    }

    // Calling stop() must wait for the in-flight renewal IO
    let stopResolved = false;
    const stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });
    await pumpUntil(() => stopResolved, 5);
    assert.equal(stopResolved, false, 'stop() must not resolve while stalled renewal IO is in flight');

    // Resolve stalled renewal IO
    resolveJobA();
    await stopPromise;
    assert.equal(stopResolved, true, 'stop() resolved once stalled renewal IO completed');

    // Verify proof job for JOB_B was created exactly once (progress retained, no recreation)
    const jobBCreates = store.calls.filter((c) => c === `create:${JOB_B}`).length;
    assert.equal(jobBCreates, 1, 'JOB_B proof job was created exactly once');

    // No further proof steps after stop resolved
    const stepsBefore = store.calls.filter((c) => c.startsWith('step:')).length;
    mock.timers.tick(10_000);
    await pumpUntil(() => store.calls.filter((c) => c.startsWith('step:')).length > stepsBefore, 5);
    const stepsAfter = store.calls.filter((c) => c.startsWith('step:')).length;
    assert.equal(stepsAfter, stepsBefore, 'zero proof steps executed after stop resolved');
  } finally {
    try {
      resolveJobA?.();
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('late stale conflict and late stale expired transient failure preserve replacement held job, while current-generation failures clean up', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  let rejectRenewalA: ((err: Error) => void) | undefined;
  let rejectRenewalB: ((err: Error) => void) | undefined;
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_OP = '018f2780-0000-7000-8000-0000000000a1';
    store.leaseUntil = Date.now() + 10_000;
    let mono = 0;

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 100,
      concurrency: 1,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });
    worker.start();

    // --- Scenario 1: Late stale conflict does not evict successor replacement ---
    const renewalBarrierA = new Promise<AdjudicationClaimGrant>((_res, rej) => {
      rejectRenewalA = rej;
    });

    let renewalAStarted = false;
    store.renewAdjudication = async (params) => {
      if (params.grant.generation === '1') {
        renewalAStarted = true;
        return renewalBarrierA;
      }
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, String(Number(params.grant.generation) + 1));
    };

    store.claimable = [{ gameId: GAME, operationId: JOB_OP, generation: '0' }];
    store.stepProofJob = (op: string) => {
      if (op === JOB_OP) {
        mock.timers.tick(6_000); // advances past half-lease (6s of 10s), renewal timer fires
        throw new Error('step error during proof');
      }
      return step('ready');
    };

    // Pass 1: Claims JOB_OP (generation '1' grant). Step advances clock, triggering renewalA.
    // Step throws, causing #continue to catch and clean up held_A.
    mock.timers.tick(0);
    await pumpUntil(() => renewalAStarted);
    assert.equal(renewalAStarted, true, 'renewal for held_A was initiated in background');

    // Wait for pass 1 to complete and cleanup held_A
    await pumpUntil(() => store.calls.filter((c) => c === 'cancel').length >= 1);

    // Advance clock past held_A's 10s lease so held_A's old grant is genuinely expired
    mock.timers.tick(5_000);

    // Refresh store.leaseUntil for new claim so replacement held_B is fresh/live
    store.leaseUntil = Date.now() + 10_000;
    store.claimable = [{ gameId: GAME, operationId: JOB_OP, generation: '1' }];
    store.stepProofJob = (_op: string, budget: number) => {
      if (budget > 0) mono += 1;
      return step('active');
    };

    // Tick pollMs to trigger pass 2: re-claims JOB_OP at generation '1' -> grant generation '2' (held_B)
    mock.timers.tick(100);
    await pumpUntil(() => store.claims.length >= 2);
    await pumpUntil(() => store.calls.filter((c) => c.startsWith('create')).length >= 2);

    const dropsBeforeConflict = store.calls.filter((c) => c === 'cancel' || c === 'evict').length;

    // Now late background renewal for held_A rejects with AdjudicationConflictError
    rejectRenewalA!(new AdjudicationConflictError('lost lease on generation 1'));
    await yieldToLoop();
    await yieldToLoop();

    const dropsAfterConflict = store.calls.filter((c) => c === 'cancel' || c === 'evict').length;
    assert.equal(dropsAfterConflict, dropsBeforeConflict, 'late stale conflict must NOT cancel or evict replacement held_B');

    // Verify replacement held_B can settle successfully on next slice
    store.stepProofJob = () => step('ready');
    mock.timers.tick(100);
    await pumpUntil(() => store.settles.length >= 1);
    assert.equal(store.settles.length, 1, 'replacement held_B proceeded to settle successfully');

    // --- Scenario 2: Late stale expired transient failure does not evict successor replacement ---
    const renewalBarrierB = new Promise<AdjudicationClaimGrant>((_res, rej) => {
      rejectRenewalB = rej;
    });

    let renewalBStarted = false;
    store.renewAdjudication = async (params) => {
      if (params.grant.generation === '3') {
        renewalBStarted = true;
        return renewalBarrierB;
      }
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, String(Number(params.grant.generation) + 1));
    };

    store.leaseUntil = Date.now() + 10_000;
    store.claimable = [{ gameId: GAME, operationId: JOB_OP, generation: '2' }];
    store.stepProofJob = (op: string) => {
      if (op === JOB_OP) {
        mock.timers.tick(6_000); // past half-lease of 10s, triggers renewalB
        throw new Error('step error 2');
      }
      return step('ready');
    };

    mock.timers.tick(100);
    await pumpUntil(() => renewalBStarted);
    assert.equal(renewalBStarted, true);
    await pumpUntil(() => store.calls.filter((c) => c === 'cancel').length >= 2);

    // Advance clock past held_C's 10s lease so held_C's old grant is genuinely expired
    mock.timers.tick(5_000);

    // Re-claim JOB_OP at generation '3' -> grant generation '4' (held_D) with fresh live 10s lease
    store.leaseUntil = Date.now() + 10_000;
    store.claimable = [{ gameId: GAME, operationId: JOB_OP, generation: '3' }];
    store.stepProofJob = (_op: string, budget: number) => {
      if (budget > 0) mono += 1;
      return step('active');
    };
    mock.timers.tick(100);
    await pumpUntil(() => store.claims.length >= 4);
    await pumpUntil(() => store.calls.filter((c) => c.startsWith('create')).length >= 4);

    const dropsBeforeTransient = store.calls.filter((c) => c === 'cancel' || c === 'evict').length;

    // Late renewal for held_C fails with transient error when held_C's lease is expired
    rejectRenewalB!(new Error('transient network failure'));
    await yieldToLoop();
    await yieldToLoop();

    const dropsAfterTransient = store.calls.filter((c) => c === 'cancel' || c === 'evict').length;
    assert.equal(dropsAfterTransient, dropsBeforeTransient, 'late stale expired failure must NOT cancel or evict replacement held_D');

    // --- Scenario 3: Current-generation failures STILL clean up ---
    const cancelsBeforeCurrentFailure = store.calls.filter((c) => c === 'cancel').length;
    store.renewAdjudication = async () => {
      throw new AdjudicationConflictError('lost lease on current gen');
    };
    mock.timers.tick(6_000); // advances past half-lease of held_D's 10s lease, firing renewal
    await pumpUntil(() => store.calls.filter((c) => c === 'cancel').length > cancelsBeforeCurrentFailure);
    assert.ok(
      store.calls.filter((c) => c === 'cancel').length > cancelsBeforeCurrentFailure,
      'current-generation conflict cleans up held_D',
    );
  } finally {
    try {
      try { rejectRenewalA?.(new Error('cleanup')); } catch {}
      try { rejectRenewalB?.(new Error('cleanup')); } catch {}
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('transient outage has bounded attempts across a long mock-time window and no busy retry loop, while healthy job repeatedly renews strictly before deadlines and stop owns in-flight IO', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  let resolveStalledIO!: () => void;
  const stalledIOBarrier = new Promise<void>((resolve) => {
    resolveStalledIO = resolve;
  });
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_HEALTHY = '018f2780-0000-7000-8000-0000000000a1';
    const JOB_FAILING = '018f2780-0000-7000-8000-0000000000a2';
    store.leaseUntil = Date.now() + 10_000;
    let mono = 0;

    store.claimable = [
      { gameId: GAME, operationId: JOB_HEALTHY, generation: '0' },
      { gameId: GAME, operationId: JOB_FAILING, generation: '0' },
    ];
    store.stepProofJob = (_op: string, budget: number) => {
      if (budget > 0) mono += 1;
      return step('active');
    };

    let jobBAttempts = 0;
    let jobAAttempts = 0;
    const jobATimes: Array<{ at: number; leaseUntil: number }> = [];
    let pauseFailingIO = false;

    store.renewAdjudication = async (params) => {
      if (params.grant.operationId === JOB_FAILING) {
        jobBAttempts += 1;
        if (pauseFailingIO) {
          await stalledIOBarrier;
        }
        throw new Error('transient database outage');
      }
      // JOB_HEALTHY succeeds
      assert.ok(
        Date.now() < params.grant.leaseUntil.getTime(),
        `healthy renewal at ${Date.now()} strictly before deadline ${params.grant.leaseUntil.getTime()}`,
      );
      jobAAttempts += 1;
      jobATimes.push({ at: Date.now(), leaseUntil: params.grant.leaseUntil.getTime() });
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, String(jobAAttempts + 1));
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      concurrency: 1,
      proofSliceMs: 1,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    worker.start();
    mock.timers.tick(0);
    await pumpUntil(() => store.claims.length >= 2);

    // Advance to 5,000ms: half-lease mark where renewals become due
    mock.timers.tick(5_000);
    await pumpUntil(() => jobBAttempts >= 1);
    assert.equal(jobBAttempts, 1, 'first renewal attempt made for failing job at half-lease');

    // Advance by 100ms in 10ms steps (10 ticks): in baseline 6fa, this triggers a 10ms retry loop
    // making ~10 additional attempts. Under backoff, delay is >= 500ms so 0 additional attempts happen.
    for (let i = 0; i < 10; i++) {
      mock.timers.tick(10);
      await pumpUntil(() => false, 1);
    }
    assert.equal(jobBAttempts, 1, 'no 10ms busy retry loop during backoff window');

    // Advance across long mock-time window (next 20,000 ms) in 500ms steps with event-loop pumping
    for (let elapsed = 0; elapsed < 20_000; elapsed += 500) {
      mock.timers.tick(500);
      await pumpUntil(() => false, 1);
    }

    // Failing job had bounded attempts (no busy loop), not hundreds
    assert.ok(jobBAttempts <= 6, `failing job attempts must be bounded by backoff (actual: ${jobBAttempts})`);

    // Healthy job renewed multiple times strictly before its actual deadlines
    assert.ok(jobAAttempts >= 2, `healthy job renewed multiple times (actual: ${jobAAttempts})`);
    for (const record of jobATimes) {
      assert.ok(record.at < record.leaseUntil, 'healthy renewal strictly before deadline');
    }

    // Now test stop owns in-flight renewal IO:
    // Re-admit a failing job whose renewal IO pauses on barrier
    pauseFailingIO = true;
    store.claimable = [{ gameId: GAME, operationId: JOB_FAILING, generation: '1' }];
    mock.timers.tick(0);
    await pumpUntil(() => store.claims.some((c) => c.operationId === JOB_FAILING && c.expectedGeneration === '1'));
    mock.timers.tick(5_000);
    const attemptsBeforeStop = jobBAttempts;
    await pumpUntil(() => jobBAttempts > attemptsBeforeStop);

    let stopResolved = false;
    const stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });
    await pumpUntil(() => stopResolved, 5);
    assert.equal(stopResolved, false, 'stop() must not resolve while renewal IO is in flight');

    resolveStalledIO();
    await stopPromise;
    assert.equal(stopResolved, true, 'stop() resolved once renewal IO completed');
  } finally {
    try {
      resolveStalledIO?.();
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('foreground continuation retains live proof progress through transient renewal failure and settles after backoff retry before expiry', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_OP = '018f2780-0000-7000-8000-0000000000a1';
    store.leaseUntil = Date.now() + 10_000;
    let mono = 0;
    let workSteps = 0;

    store.claimable = [{ gameId: GAME, operationId: JOB_OP, generation: '0' }];
    store.stepProofJob = (_op: string, budget: number) => {
      if (budget === 0) {
        return step('active');
      }
      mono += 100;
      workSteps += 1;
      if (workSteps < 3) {
        return step('active');
      }
      return step('ready');
    };

    let renewalCalls = 0;
    const renewalTimes: number[] = [];
    store.renewAdjudication = async (params) => {
      renewalCalls += 1;
      renewalTimes.push(Date.now());
      if (renewalCalls === 1) {
        throw new Error('transient database outage');
      }
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, String(renewalCalls + 1));
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 100,
      concurrency: 1,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    // Pass 1: Claims JOB_OP (generation '1' grant, leaseUntil = 10_000). Runs slice 1 (budget > 0).
    const pass1 = await worker.runPass();
    assert.equal(pass1.settled, 0);
    assert.equal(pass1.pending, 1, 'held job remains pending after slice 1');
    assert.equal(store.calls.filter((c) => c === `create:${JOB_OP}`).length, 1, 'proof job created once');
    assert.equal(workSteps, 1, 'first meaningful work slice executed');

    // Advance clock to 6,000ms: lease remaining is 4,000ms <= 5,000ms, so renewal is due
    mock.timers.tick(6_000);

    // Pass 2: Foreground continuation executes #sweepHeld -> #continue.
    // #continue encounters transient renewal failure while grant is still live (remaining 4,000ms > 0).
    // The held job is NOT evicted or cancelled; progress is retained and slice 2 runs.
    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 0);
    assert.equal(pass2.pending, 1, 'held job remains pending through recoverable failure');
    assert.equal(renewalCalls, 1, 'first renewal attempt made in foreground continuation');
    assert.equal(workSteps, 2, 'second work slice executed during backoff without evicting proof');
    assert.equal(store.calls.filter((c) => c === `create:${JOB_OP}`).length, 1, 'proof job not reinitialized');
    assert.equal(store.calls.filter((c) => c === 'cancel').length, 0, 'no cancellation or eviction during live backoff');

    // Advance mock time by 500ms (backoff retry delay): now retry is due at 6,500ms, strictly before 10,000ms expiry
    mock.timers.tick(500);

    // Pass 3: Renewal retry succeeds, extending lease. Slice 3 returns ready and settles.
    const pass3 = await worker.runPass();
    assert.equal(pass3.settled, 1, 'settled successfully after backoff retry');
    assert.equal(pass3.pending, 0, 'no pending jobs left after settlement');
    assert.equal(renewalCalls, 2, 'retry attempt was made');
    assert.equal(renewalTimes[0], 6_000, 'first renewal attempt at half-lease mark');
    assert.equal(renewalTimes[1], 6_500, 'second renewal retry after bounded backoff');
    assert.equal(workSteps, 3, 'completed three meaningful work slices');
    assert.equal(store.settles.length, 1, 'settlement completed');
    assert.equal(store.calls.filter((c) => c === `create:${JOB_OP}`).length, 1, 'proof job created exactly once across entire lifecycle');
    assert.equal(store.calls.filter((c) => c === 'cancel').length, 1, 'cancel was only from final settlement cleanup');
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('short 10ms leases renew strictly before expiry across multiple intervals, retain proof progress, and clean up on actual expiry', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  let resolveJobA!: () => void;
  const jobABarrier = new Promise<void>((resolve) => {
    resolveJobA = resolve;
  });
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const JOB_A = '018f2780-0000-7000-8000-0000000000a1';
    const JOB_B = '018f2780-0000-7000-8000-0000000000a2';
    store.leaseUntil = Date.now() + 10;
    let mono = 0;
    let jobBSlices = 0;

    store.claimable = [
      { gameId: GAME, operationId: JOB_A, generation: '0' },
      { gameId: GAME, operationId: JOB_B, generation: '0' },
    ];
    store.stepProofJob = (op: string, budget: number) => {
      if (budget > 0) {
        mono += 2;
        if (op === JOB_B) jobBSlices += 1;
      }
      return step('active');
    };

    let jobARenewCalls = 0;
    let jobBRenewCalls = 0;
    const jobBRenewTimes: Array<{ at: number; leaseUntil: number }> = [];

    store.renewAdjudication = async (params) => {
      if (params.grant.operationId === JOB_A) {
        jobARenewCalls += 1;
        await jobABarrier;
        return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, '2');
      }
      assert.ok(
        Date.now() < params.grant.leaseUntil.getTime(),
        `JOB_B background renewal at ${Date.now()} strictly before lease expired (${params.grant.leaseUntil.getTime()})`,
      );
      jobBRenewCalls += 1;
      jobBRenewTimes.push({ at: Date.now(), leaseUntil: params.grant.leaseUntil.getTime() });
      return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, String(jobBRenewCalls + 1));
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10,
      pollMs: 10,
      concurrency: 1,
      proofSliceMs: 2,
      publish: async () => {},
      monotonic: () => mono + (Date.now() - t0),
      now: () => Date.now(),
    });

    worker.start();
    // Fire pass 1 at delay 0: admits both jobs, leaves both pending in #inFlight
    mock.timers.tick(0);
    await pumpUntil(() => store.claims.length >= 2);

    // Advance clock across 25ms (>2 full 10ms lease intervals) in 1ms steps with bounded event-loop pumping.
    // While the foreground lane remains stalled on JOB_A, JOB_B's renewals must be scheduled and run in the background.
    for (let elapsed = 0; elapsed < 25; elapsed += 1) {
      mock.timers.tick(1);
      await pumpUntil(() => false, 1);
    }

    // Verify multiple timely background renewals completed strictly before deadlines
    assert.equal(jobARenewCalls, 1, 'only one renewal initiated for stalled JOB_A');
    assert.ok(jobBRenewCalls >= 3, `multiple timely background renewals completed for JOB_B (actual: ${jobBRenewCalls})`);
    assert.ok(jobBRenewTimes.length >= 3, 'recorded multiple timely renewals for JOB_B');
    for (const record of jobBRenewTimes) {
      assert.ok(
        record.at < record.leaseUntil,
        `renewal at ${record.at} was strictly before lease deadline ${record.leaseUntil}`,
      );
    }

    // Proof job for JOB_B was created exactly once across intervals; progress was retained
    assert.equal(store.calls.filter((c) => c === `create:${JOB_B}`).length, 1, 'proof job for JOB_B created exactly once');
    assert.equal(store.calls.filter((c) => c === `create:${JOB_A}`).length, 1, 'proof job for JOB_A created exactly once');
    assert.ok(jobBSlices >= 1, 'proof progress was stepped');
    assert.equal(store.calls.filter((c) => c === 'cancel').length, 0, 'no cancellation during active intervals');

    // Calling stop() must wait for the in-flight renewal IO of JOB_A
    let stopResolved = false;
    const stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });
    await pumpUntil(() => stopResolved, 5);
    assert.equal(stopResolved, false, 'stop() must not resolve while stalled renewal IO is in flight');

    resolveJobA();
    await stopPromise;
    assert.equal(stopResolved, true, 'stop() resolved once renewal IO completed');
  } finally {
    try {
      resolveJobA?.();
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('non-async publish callback throwing synchronously on first delivery retries in exact FIFO order and releases clock only after delivery', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const OP = '018f2780-0000-7000-8000-0000000000b1';
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stops = [];
    store.stepProofJob = () => step('ready');

    // A real game has one current stop, created when settlement commits
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    let syncThrow = true;
    const published: AdjudicationChange[] = [];
    const publishCallback = (change: AdjudicationChange): Promise<void> => {
      if (syncThrow) {
        syncThrow = false;
        throw new Error('synchronous publish failure');
      }
      published.push(change);
      return Promise.resolve();
    };

    let mono = 0;
    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 100,
      concurrency: 1,
      publish: publishCallback,
      monotonic: () => mono,
      now: () => Date.now(),
    });

    // Pass 1: Settles OP. Synchronous throw in publish leaves notice queued.
    // Clock release must NOT occur before delivery.
    const pass1 = await worker.runPass();
    assert.equal(pass1.settled, 1, 'OP settled in store');
    assert.equal(pass1.released, 0, 'no immediate release before notice delivery');
    assert.equal(published.length, 0, 'notice not delivered due to synchronous publish error');
    assert.equal(store.releases.length, 0, 'clock release blocked while notice is unpublished');

    mono += 200;
    // Pass 2: Retry flushes OP notice first, and clock release occurs only after delivery.
    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 0, 'no new operations settled in pass 2');
    assert.equal(pass2.failed, 0, 'pass 2 completed without unhandled publication failures');
    assert.equal(pass2.released, 1, 'clock released after notice delivered');
    assert.equal(store.releases.length, 1, 'store recorded clock release');
    assert.deepEqual(published.map((c) => c.kind), ['settled', 'released'], 'settled notice delivered before released notice in exact FIFO order');

    const first = published[0];
    if (!first || first.kind !== 'settled') {
      assert.fail('expected first published change to be settled');
    }
    assert.equal(first.receipt.operationId, OP, 'settled notice has matching operationId');

    const second = published[1];
    if (!second || second.kind !== 'released') {
      assert.fail('expected second published change to be released');
    }
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('stop during in-flight settlement observes halting on publication, and restart retries retained notice and releases clock', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  let resolveSettlement!: () => void;
  const settlementBarrier = new Promise<void>((resolve) => {
    resolveSettlement = resolve;
  });
  try {
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const OP_STOP = '018f2780-0000-7000-8000-0000000000c1';
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP_STOP, generation: '0' }];
    store.stops = [];
    store.stepProofJob = () => step('ready');

    let settlementEntered = false;
    let pauseSettlement = true;
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      if (pauseSettlement) {
        pauseSettlement = false;
        settlementEntered = true;
        await settlementBarrier;
      }
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    const published: AdjudicationChange[] = [];
    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 100,
      concurrency: 1,
      publish: async (change) => {
        published.push(change);
      },
      now: () => Date.now(),
    });

    worker.start();
    mock.timers.tick(0);

    // Wait until in-flight settlement has entered the barrier
    await pumpUntil(() => settlementEntered);
    assert.equal(settlementEntered, true, 'settlement IO entered');

    // While settlement IO is in flight, call worker.stop()
    let stopResolved = false;
    const stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });

    // Verify stop() does not resolve while settlement IO is paused
    await pumpUntil(() => stopResolved, 5);
    assert.equal(stopResolved, false, 'worker.stop() waits for in-flight settlement pass');

    // Release settlement barrier so pass can complete settlement and attempt publication
    resolveSettlement();
    await stopPromise;
    assert.equal(stopResolved, true, 'worker.stop() resolved after settlement completed');

    // While halting during stop, publication was skipped/deferred and notice was retained
    assert.equal(published.length, 0, 'notice was not published while worker was halting');
    assert.equal(store.releases.length, 0, 'clock release deferred while worker was halting');

    // Restart worker: restarted worker must drain retained notice and release clock
    worker.start();
    mock.timers.tick(0);
    await pumpUntil(() => store.releases.length >= 1);

    assert.equal(store.releases.length, 1, 'clock released once safe after restart');
    assert.equal(published.length, 2, 'both settled and released notices delivered on restart');

    const first = published[0];
    if (!first || first.kind !== 'settled') {
      assert.fail('expected first published change to be settled');
    }
    assert.equal(first.receipt.operationId, OP_STOP, 'retained notice delivered for OP_STOP');

    const second = published[1];
    if (!second || second.kind !== 'released') {
      assert.fail('expected second published change to be released');
    }
  } finally {
    try {
      resolveSettlement?.();
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('caller-handled reporting failure leaves no orphan cleanup rejection through real public runPass', async () => {
  const store = new FakeStore({ now: 0 });
  store.stepProofJob = () => step('ready');
  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    now: () => 0,
    publish: () => {
      throw new Error('publication failed');
    },
    failuresCounter: {
      inc: () => {
        throw new Error('reporting failed');
      },
    },
  });
  await assert.rejects(worker.runPass(), /reporting failed/);
  await yieldToLoop();
  await worker.stop();
});

interface Barrier {
  readonly promise: Promise<void>;
  resolve(): void;
}

function createBarrier(): Barrier {
  let resolver: (() => void) | undefined;
  const promise = new Promise<void>((res) => {
    resolver = res;
  });
  if (!resolver) {
    throw new Error('Promise executor did not run synchronously');
  }
  return { promise, resolve: resolver };
}

test('manual stop during awaited claim or renew waits for in-flight pass IO, halts prompt proof, and leaves no store work after shutdown', async () => {
  // Scenario A: Manual pass paused in claimAdjudication when stop is called
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    let worker: AdjudicationWorker | undefined;
    const claimBarrier = createBarrier();
    let claimEntered = false;
    let passPromise: Promise<unknown> | undefined;
    let stopPromise: Promise<unknown> | undefined;

    try {
      worker = new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        publish: async () => {},
        now: () => clock.now,
      });

      const origClaim = store.claimAdjudication.bind(store);
      store.claimAdjudication = async (params) => {
        claimEntered = true;
        await claimBarrier.promise;
        return origClaim(params);
      };

      // Directly invoke runPass (manual pass, worker.start() was not called)
      passPromise = worker.runPass();
      await pumpUntil(() => claimEntered);
      assert.equal(claimEntered, true, 'claimAdjudication entered in manual pass');

      let stopResolved = false;
      stopPromise = worker.stop().then(() => {
        stopResolved = true;
      });

      // Bounded pump: stop() must NOT resolve while claim IO is in flight
      await pumpUntil(() => stopResolved, 5);
      assert.equal(stopResolved, false, 'worker.stop() must wait for in-flight claim IO');

      // Release claim barrier
      claimBarrier.resolve();
      await stopPromise;
      assert.equal(stopResolved, true, 'worker.stop() resolved after claim IO completed');

      const passResult = await passPromise;
      assert.equal((passResult as { settled: number }).settled, 0, 'pass did not settle');
      assert.equal(store.settles.length, 0, 'no settlement executed after stop');
      assert.equal(store.releases.length, 0, 'no release executed after stop');
      assert.equal(store.calls.filter((c) => c.startsWith('step:')).length, 0, 'no proof step executed after stop');
    } finally {
      claimBarrier.resolve();
      try { await passPromise; } catch {}
      try { await stopPromise; } catch {}
      if (worker) await worker.stop();
    }
  }

  // Scenario B: Manual pass paused in renewAdjudication when stop is called
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.leaseUntil = clock.now + 10_000;
    let mono = 0;
    store.stepProofJob = () => {
      mono += 100;
      return step('active');
    };

    let worker: AdjudicationWorker | undefined;
    const renewBarrier = createBarrier();
    let renewEntered = false;
    let pass2Promise: Promise<unknown> | undefined;
    let stopPromise: Promise<unknown> | undefined;

    try {
      worker = new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        leaseMs: 10_000,
        proofSliceMs: 50,
        publish: async () => {},
        monotonic: () => mono,
        now: () => clock.now,
      });

      // Pass 1 admits job, stays pending in #inFlight
      const p1 = await worker.runPass();
      assert.equal(p1.pending, 1);

      // Advance clock so renewal is due
      clock.now += 6_000;
      mono += 6_000;

      const origRenew = store.renewAdjudication.bind(store);
      store.renewAdjudication = async (params) => {
        renewEntered = true;
        await renewBarrier.promise;
        return origRenew(params);
      };

      // Pass 2 runs #continue which enters renewAdjudication
      pass2Promise = worker.runPass();
      await pumpUntil(() => renewEntered);
      assert.equal(renewEntered, true, 'renewAdjudication entered in manual pass');

      let stopResolved = false;
      stopPromise = worker.stop().then(() => {
        stopResolved = true;
      });

      await pumpUntil(() => stopResolved, 5);
      assert.equal(stopResolved, false, 'worker.stop() must wait for in-flight renewal IO');

      renewBarrier.resolve();
      await stopPromise;
      assert.equal(stopResolved, true, 'worker.stop() resolved after renewal IO completed');

      await pass2Promise;
      assert.equal(store.settles.length, 0, 'no settlement executed after stop');
      assert.equal(store.calls.filter((c) => c === 'cancel').length >= 1, true, 'held job cancelled on stop');
      assert.equal(store.calls.filter((c) => c === 'evict').length >= 1, true, 'held job evicted on stop');
    } finally {
      renewBarrier.resolve();
      try { await pass2Promise; } catch {}
      try { await stopPromise; } catch {}
      if (worker) await worker.stop();
    }
  }
});

test('two overlapping direct runPass calls serialize, preventing concurrent execution or duplicate settlement', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
  store.stepProofJob = () => step('ready');

  let pass1InIO = false;
  let concurrentPassIO = false;
  const ioBarrier = createBarrier();

  let worker: AdjudicationWorker | undefined;
  let p1: Promise<unknown> | undefined;
  let p2: Promise<unknown> | undefined;

  try {
    const origCreate = store.createProofJob.bind(store);
    store.createProofJob = async (gameId, op) => {
      if (pass1InIO) {
        concurrentPassIO = true;
      }
      pass1InIO = true;
      await ioBarrier.promise;
      pass1InIO = false;
      return origCreate(gameId, op);
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publish: async () => {},
      now: () => clock.now,
    });

    // Call direct pass 1
    p1 = worker.runPass();
    await pumpUntil(() => pass1InIO);
    assert.equal(pass1InIO, true, 'pass 1 entered createProofJob');

    // Concurrently call direct pass 2 while pass 1 is waiting on barrier
    p2 = worker.runPass();
    await yieldToLoop();
    await yieldToLoop();

    assert.equal(concurrentPassIO, false, 'pass 2 must not enter pass IO while pass 1 is in-flight');

    // Release barrier to let pass 1 complete, then pass 2 runs serialized
    ioBarrier.resolve();
    const [res1, res2] = await Promise.all([p1, p2]);

    assert.equal(concurrentPassIO, false, 'passes never overlapped concurrently');
    assert.equal((res1 as { settled: number }).settled, 1, 'pass 1 settled the job');
    assert.equal((res2 as { settled: number }).settled, 0, 'pass 2 did not double-settle the job');
    assert.equal(store.settles.length, 1, 'store settled adjudication exactly once');
    assert.equal(store.calls.filter((c) => c === 'create').length, 1, 'proof job created exactly once');
  } finally {
    ioBarrier.resolve();
    try { await p1; } catch {}
    try { await p2; } catch {}
    if (worker) await worker.stop();
  }
});

test('scheduled pass and direct runPass serialize without concurrent execution or duplicate settlement', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  const scheduledIOBarrier = createBarrier();
  let directPromise: Promise<unknown> | undefined;
  try {
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');

    let scheduledInIO = false;
    let directEnteredConcurrent = false;

    const origCreate = store.createProofJob.bind(store);
    store.createProofJob = async (gameId, op) => {
      if (scheduledInIO) {
        directEnteredConcurrent = true;
      }
      scheduledInIO = true;
      await scheduledIOBarrier.promise;
      scheduledInIO = false;
      return origCreate(gameId, op);
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 100,
      publish: async () => {},
      now: () => Date.now(),
    });

    worker.start();
    // Fire scheduled pass from tick(0)
    mock.timers.tick(0);
    await pumpUntil(() => scheduledInIO);
    assert.equal(scheduledInIO, true, 'scheduled pass entered createProofJob');

    // While scheduled pass is paused on barrier, call direct runPass()
    directPromise = worker.runPass();
    await yieldToLoop();
    await yieldToLoop();

    assert.equal(directEnteredConcurrent, false, 'direct runPass must not execute concurrently with scheduled pass');

    // Release scheduled pass barrier
    scheduledIOBarrier.resolve();
    const directResult = await directPromise;

    assert.equal(directEnteredConcurrent, false, 'passes remained strictly serialized');
    assert.equal((directResult as { settled: number }).settled, 0, 'direct pass did not re-settle already settled job');
    assert.equal(store.settles.length, 1, 'operation settled exactly once');
    assert.equal(store.calls.filter((c) => c === 'create').length, 1, 'proof job created exactly once');
  } finally {
    try {
      scheduledIOBarrier.resolve();
      try { await directPromise; } catch {}
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('start called while stop is waiting queues restart until stop cleanup completes, without dropping new generation jobs', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  const jobABarrier = createBarrier();
  let stopPromise: Promise<unknown> | undefined;
  try {
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const OP_GEN1 = '018f2780-0000-7000-8000-000000000001';
    const OP_GEN2 = '018f2780-0000-7000-8000-000000000002';
    store.claimable = [{ gameId: GAME, operationId: OP_GEN1, generation: '0' }];
    store.stepProofJob = () => step('ready');

    let jobAEntered = false;
    const createdOps: string[] = [];
    const lifecycleEvents: string[] = [];

    const origCancel = store.cancelProofJob.bind(store);
    store.cancelProofJob = (op?: string) => {
      if (typeof op === 'string') {
        lifecycleEvents.push(`cancel:${op}`);
      }
      origCancel();
    };

    const origEvict = store.evictProofJob.bind(store);
    store.evictProofJob = (op?: string) => {
      if (typeof op === 'string') {
        lifecycleEvents.push(`evict:${op}`);
      }
      return origEvict();
    };

    const origClaim = store.claimAdjudication.bind(store);
    store.claimAdjudication = async (params) => {
      lifecycleEvents.push(`claim:${params.operationId}`);
      return origClaim(params);
    };

    const origCreate = store.createProofJob.bind(store);
    store.createProofJob = async (gameId, op) => {
      if (typeof op === 'string') {
        createdOps.push(op);
        lifecycleEvents.push(`create:${op}`);
      }
      if (op === OP_GEN1) {
        jobAEntered = true;
        await jobABarrier.promise;
      }
      return origCreate(gameId, op);
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 100,
      publish: async () => {},
      now: () => Date.now(),
    });

    worker.start();
    // Fire pass 1 at delay 0: enters createProofJob for OP_GEN1 and pauses on barrier
    mock.timers.tick(0);
    await pumpUntil(() => jobAEntered);
    assert.equal(jobAEntered, true, 'OP_GEN1 entered createProofJob');

    // Call stop() while OP_GEN1 IO is in-flight
    let stopResolved = false;
    stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });

    await pumpUntil(() => stopResolved, 5);
    assert.equal(stopResolved, false, 'stop() must not resolve while OP_GEN1 IO is in-flight');

    // Call start() while stop is waiting: restart must be queued, not launched prematurely
    worker.start();

    // Prepare fresh claimable job for generation 2
    store.claimable = [{ gameId: GAME, operationId: OP_GEN2, generation: '0' }];

    // Advance timer/microtask while prior stop IO is still unresolved on the barrier:
    // On broken 464 (or a mutant without restart queueing), start() immediately cleared halting/stopped
    // and scheduled timer(0), firing a premature pass that claims/creates OP_GEN2 while stop is waiting.
    mock.timers.tick(0);
    await pumpUntil(() => store.claims.length >= 2, 5);

    // Verify no premature new-lifecycle IO occurred while old stop was waiting
    assert.equal(stopResolved, false, 'stop() remains unresolved while old IO is pending');
    assert.equal(
      store.claims.some((c) => c.operationId === OP_GEN2),
      false,
      'new generation job must not be claimed before prior stop completes',
    );
    assert.equal(
      createdOps.includes(OP_GEN2),
      false,
      'new generation job must not be created before prior stop completes',
    );
    assert.equal(
      store.settles.length,
      0,
      'no settlement must occur before prior stop completes',
    );

    // Release OP_GEN1 IO to allow prior stop to complete its lifecycle and cleanup
    jobABarrier.resolve();
    await stopPromise;
    assert.equal(stopResolved, true, 'stop() resolved after OP_GEN1 completed');
    assert.ok(createdOps.includes(OP_GEN1), 'OP_GEN1 proof job created');

    // Prior stop must have halted generation 1 without settling it
    assert.equal(
      store.settles.some((s) => s.operationId === OP_GEN1),
      false,
      'generation 1 was halted on stop without settling',
    );

    // Now queued restart takes effect and schedules tick at delay 0 for generation 2
    mock.timers.tick(0);
    await pumpUntil(() => store.settles.some((s) => s.operationId === OP_GEN2));

    assert.ok(
      createdOps.includes(OP_GEN2),
      'generation 2 proof job was created in controller',
    );
    assert.ok(
      store.settles.some((s) => s.operationId === OP_GEN2),
      'generation 2 job settled successfully on queued restart without being dropped by old stop',
    );

    // Explicit operation-tagged observable sequence: old OP_GEN1 cancel/evict precede OP_GEN2 claim/create
    const cancelGen1Idx = lifecycleEvents.indexOf(`cancel:${OP_GEN1}`);
    const evictGen1Idx = lifecycleEvents.indexOf(`evict:${OP_GEN1}`);
    const claimGen2Idx = lifecycleEvents.indexOf(`claim:${OP_GEN2}`);
    const createGen2Idx = lifecycleEvents.indexOf(`create:${OP_GEN2}`);

    assert.ok(cancelGen1Idx !== -1, 'OP_GEN1 must be cancelled during stop cleanup');
    assert.ok(evictGen1Idx !== -1, 'OP_GEN1 must be evicted during stop cleanup');
    assert.ok(claimGen2Idx !== -1, 'OP_GEN2 must be claimed in generation 2');
    assert.ok(createGen2Idx !== -1, 'OP_GEN2 must be created in generation 2');

    assert.ok(
      cancelGen1Idx < claimGen2Idx,
      `old OP_GEN1 cancel (idx ${cancelGen1Idx}) must precede OP_GEN2 claim (idx ${claimGen2Idx})`,
    );
    assert.ok(
      evictGen1Idx < claimGen2Idx,
      `old OP_GEN1 evict (idx ${evictGen1Idx}) must precede OP_GEN2 claim (idx ${claimGen2Idx})`,
    );
    assert.ok(
      cancelGen1Idx < createGen2Idx,
      `old OP_GEN1 cancel (idx ${cancelGen1Idx}) must precede OP_GEN2 create (idx ${createGen2Idx})`,
    );
    assert.ok(
      evictGen1Idx < createGen2Idx,
      `old OP_GEN1 evict (idx ${evictGen1Idx}) must precede OP_GEN2 create (idx ${createGen2Idx})`,
    );
  } finally {
    try {
      jobABarrier.resolve();
      try { await stopPromise; } catch {}
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('stop called while queued restart is pending cancels restart and leaves worker stopped until subsequent explicit start', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  const barrier = createBarrier();
  let stop1Promise: Promise<unknown> | undefined;
  let stop2Promise: Promise<unknown> | undefined;
  try {
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const OP_PAUSED = '018f2780-0000-7000-8000-0000000000d1';
    const OP_NEXT = '018f2780-0000-7000-8000-0000000000d2';
    store.claimable = [{ gameId: GAME, operationId: OP_PAUSED, generation: '0' }];
    store.stepProofJob = () => step('ready');

    let pausedEntered = false;
    const createdOps: string[] = [];

    const origCreate = store.createProofJob.bind(store);
    store.createProofJob = async (gameId, op) => {
      if (typeof op === 'string') {
        createdOps.push(op);
      }
      if (op === OP_PAUSED) {
        pausedEntered = true;
        await barrier.promise;
      }
      return origCreate(gameId, op);
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      pollMs: 100,
      publish: async () => {},
      now: () => Date.now(),
    });

    worker.start();
    mock.timers.tick(0);
    await pumpUntil(() => pausedEntered);
    assert.equal(pausedEntered, true, 'OP_PAUSED entered in-flight IO');

    // 1. First stop: initiates shutdown, awaits in-flight IO
    let stop1Resolved = false;
    stop1Promise = worker.stop().then(() => {
      stop1Resolved = true;
    });
    await pumpUntil(() => stop1Resolved, 5);
    assert.equal(stop1Resolved, false, 'first stop must await in-flight IO');

    // 2. Call start() while stop is waiting (queues restart)
    worker.start();

    // 3. Call stop() AGAIN while prior shutdown is still waiting (must cancel queued restart)
    let stop2Resolved = false;
    stop2Promise = worker.stop().then(() => {
      stop2Resolved = true;
    });
    await pumpUntil(() => stop2Resolved, 5);
    assert.equal(stop2Resolved, false, 'second stop must also await in-flight IO');

    // Prepare fresh work in store
    store.claimable = [{ gameId: GAME, operationId: OP_NEXT, generation: '0' }];

    // 4. Release barrier: shutdown IO completes
    barrier.resolve();
    await Promise.all([stop1Promise, stop2Promise]);
    assert.equal(stop1Resolved, true, 'first stop resolved after IO finished');
    assert.equal(stop2Resolved, true, 'second stop resolved after IO finished');

    // 5. Advance timers and microtasks: assert no new claim/create/settle or renewal starts
    mock.timers.tick(0);
    mock.timers.tick(10_000);
    await pumpUntil(() => store.claims.some((c) => c.operationId === OP_NEXT), 5);

    assert.equal(
      store.claims.some((c) => c.operationId === OP_NEXT),
      false,
      'no new claim should start when restart was cancelled by second stop',
    );
    assert.equal(
      createdOps.includes(OP_NEXT),
      false,
      'no new proof job should be created when restart was cancelled by second stop',
    );
    assert.equal(
      store.settles.some((s) => s.operationId === OP_NEXT),
      false,
      'no new settlement should occur when restart was cancelled by second stop',
    );
    assert.equal(
      store.renewals.length,
      0,
      'no renewal should start when restart was cancelled by second stop',
    );

    // 6. Explicit new start() after shutdown completes re-enables work
    worker.start();
    mock.timers.tick(0);
    await pumpUntil(() => store.settles.some((s) => s.operationId === OP_NEXT));

    assert.ok(
      store.settles.some((s) => s.operationId === OP_NEXT),
      'new generation settles after explicit start following shutdown',
    );
    assert.ok(
      createdOps.includes(OP_NEXT),
      'new proof job created after explicit start following shutdown',
    );
  } finally {
    try {
      barrier.resolve();
      try { await stop1Promise; } catch {}
      try { await stop2Promise; } catch {}
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('repeated stop and start lifecycle calls are deterministic, idempotent, and resolve safely', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  let worker: AdjudicationWorker | undefined;
  const barrier = createBarrier();
  let claimStarted = false;
  let passPromise: Promise<unknown> | undefined;
  let s1: Promise<unknown> | undefined;
  let s2: Promise<unknown> | undefined;
  let s3: Promise<unknown> | undefined;

  try {
    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publish: async () => {},
      now: () => clock.now,
    });

    // 1. Repeated stop on unstarted worker is idempotent
    await worker.stop();
    await worker.stop();

    // 2. Start worker and immediately invoke repeated starts
    worker.start();
    worker.start();
    worker.start();

    // 3. Stop while pass is in-flight: multiple concurrent stops return the same shutdown promise
    const origClaim = store.claimAdjudication.bind(store);
    store.claimAdjudication = async (params) => {
      claimStarted = true;
      await barrier.promise;
      return origClaim(params);
    };

    passPromise = worker.runPass();
    await pumpUntil(() => claimStarted);

    let stopCount = 0;
    s1 = worker.stop().then(() => { stopCount += 1; });
    s2 = worker.stop().then(() => { stopCount += 1; });
    s3 = worker.stop().then(() => { stopCount += 1; });

    await pumpUntil(() => stopCount > 0, 5);
    assert.equal(stopCount, 0, 'all concurrent stops must wait for in-flight pass IO');

    barrier.resolve();
    await Promise.all([s1, s2, s3, passPromise]);
    assert.equal(stopCount, 3, 'all concurrent stops resolved together');

    // 4. Repeated stop on already stopped worker resolves immediately
    let afterStopResolved = false;
    await worker.stop().then(() => { afterStopResolved = true; });
    assert.equal(afterStopResolved, true, 'stop on already stopped worker resolves immediately');

    // 5. Subsequent runPass on stopped worker safely returns empty pass without store work
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    const stoppedPass = await worker.runPass();
    assert.equal(stoppedPass.settled, 0);
    assert.equal(stoppedPass.failed, 0);
    assert.equal(store.settles.length, 0, 'no store work executed on stopped worker');
  } finally {
    barrier.resolve();
    await Promise.allSettled([s1, s2, s3, passPromise]);
    if (worker) await worker.stop();
  }
});

test('idle stop on fresh worker cleans retained pending jobs and disables later manual pass IO until explicit start', async () => {
  // Scenario A: Fresh worker runs manual pass leaving pending job; idle stop cleans it and disables later pass until start
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    const OP_HELD = '018f2780-0000-7000-8000-000000000099';
    store.claimable = [{ gameId: GAME, operationId: OP_HELD, generation: '0' }];
    let mono = 0;
    store.stepProofJob = () => {
      mono += 100;
      return step('active');
    };
    let worker: AdjudicationWorker | undefined;

    try {
      worker = new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        proofSliceMs: 50,
        publish: async () => {},
        monotonic: () => mono,
        now: () => clock.now,
      });

      // Pass 1: runs manually without start(), creates job, steps slice, returns pending
      const pass1 = await worker.runPass();
      assert.equal(pass1.pending, 1, 'manual pass left job pending');
      assert.equal(store.calls.filter((c) => c === 'create' || c === `create:${OP_HELD}`).length, 1, 'proof job created in controller');

      const cancelsBeforeStop = store.calls.filter((c) => c === 'cancel').length;
      const evictsBeforeStop = store.calls.filter((c) => c === 'evict').length;

      // Worker is now idle (no active pass running, activeRenewals 0, but #inFlight has 1 job).
      // Explicit stop() must NOT early-return; it must establish halting and clean the retained job!
      await worker.stop();

      const cancelsAfterStop = store.calls.filter((c) => c === 'cancel').length;
      const evictsAfterStop = store.calls.filter((c) => c === 'evict').length;
      assert.equal(cancelsAfterStop - cancelsBeforeStop, 1, 'idle stop cancelled the retained job exactly once');
      assert.equal(evictsAfterStop - evictsBeforeStop, 1, 'idle stop evicted the retained job exactly once');

      // Repeated stop on already stopped worker is idempotent and does not repeat cancel/evict
      await worker.stop();
      assert.equal(store.calls.filter((c) => c === 'cancel').length, cancelsAfterStop, 'repeated stop does not repeat cancel');

      // Later manual pass on stopped worker must perform NO IO and return empty pass
      const stepsBeforePostStopPass = store.calls.filter((c) => c.startsWith('step:')).length;
      const passAfterStop = await worker.runPass();
      assert.equal(passAfterStop.settled, 0, 'post-stop pass does not settle');
      assert.equal(passAfterStop.pending, 0, 'post-stop pass has no pending jobs');
      assert.equal(store.calls.filter((c) => c.startsWith('step:')).length, stepsBeforePostStopPass, 'zero proof steps executed on stopped worker');

      // Explicit start() re-enables work
      worker.start();
      const OP_FRESH = '018f2780-0000-7000-8000-000000000098';
      store.claimable = [{ gameId: GAME, operationId: OP_FRESH, generation: '0' }];
      store.stepProofJob = () => step('ready');

      const passAfterStart = await worker.runPass();
      assert.equal(passAfterStart.settled, 1, 'pass after explicit start settled fresh job');
    } finally {
      if (worker) await worker.stop();
    }
  }

  // Scenario B: Explicit idle empty stop prevents later manual IO
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    let workerEmpty: AdjudicationWorker | undefined;
    try {
      workerEmpty = new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        publish: async () => {},
        now: () => clock.now,
      });

      // Worker was never started and has no jobs. Call stop() while idle and empty:
      await workerEmpty.stop();

      // Later manual runPass must perform NO IO and return empty pass
      const passOnStopped = await workerEmpty.runPass();
      assert.equal(passOnStopped.settled, 0, 'post-stop pass does not settle');
      assert.equal(store.claims.length, 0, 'idle empty stop prevented subsequent manual claim IO');
      assert.equal(store.calls.length, 0, 'idle empty stop prevented subsequent controller IO');
    } finally {
      if (workerEmpty) await workerEmpty.stop();
    }
  }
});

test('maxHeldProofs defaults to 8: bounds scan/admission to 8 held proofs and admits queued work as capacity is released', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  let mono = 0;

  const totalJobs = 12;
  const allOps: Array<{ gameId: string; operationId: string; generation: string }> = [];
  for (let i = 1; i <= totalJobs; i++) {
    const hex = String(i).padStart(12, '0');
    allOps.push({
      gameId: `018f2780-0000-7000-8000-${hex}`,
      operationId: `018f2780-0000-7000-9000-${hex}`,
      generation: '0',
    });
  }
  store.claimable = [...allOps];

  store.stepProofJob = () => {
    mono += 100;
    return step('active');
  };

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    pageSize: 20,
    proofSliceMs: 50,
    publish: async () => {},
    monotonic: () => mono,
    now: () => clock.now,
  });

  // Pass 1: without maxHeldProofs option, claims default 8 proofs up to bound
  const pass1 = await worker.runPass();
  assert.equal(pass1.pending, 8);
  assert.equal(store.claims.length, 8, 'default bound claims exactly 8 jobs');
  assert.equal(pass1.more, true, 'more work waiting');

  // Pass 2: all 8 jobs held, free capacity is 0, no new claims
  const pass2 = await worker.runPass();
  assert.equal(pass2.pending, 8);
  assert.equal(store.claims.length, 8, 'no new claims while capacity of 8 is full');
  assert.equal(pass2.more, true);

  // 2 jobs finish and settle
  let settledCount = 0;
  store.stepProofJob = () => {
    mono += 100;
    settledCount += 1;
    if (settledCount <= 2) return step('ready');
    return step('active');
  };

  // Pass 3: 2 jobs settle, releasing 2 capacity slots; 2 queued jobs are admitted
  const pass3 = await worker.runPass();
  assert.equal(pass3.settled, 2);
  assert.equal(pass3.pending, 8);
  assert.equal(store.claims.length, 10, '2 queued jobs admitted after 2 slots freed');
});

test('configured maxHeldProofs bounds scan/admission and per-pass reserved slots, and frees slots when settled', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  let mono = 0;

  const totalJobs = 6;
  const allOps: Array<{ gameId: string; operationId: string; generation: string }> = [];
  for (let i = 1; i <= totalJobs; i++) {
    const hex = String(i).padStart(12, '0');
    allOps.push({
      gameId: `018f2780-0000-7000-8000-${hex}`,
      operationId: `018f2780-0000-7000-9000-${hex}`,
      generation: '0',
    });
  }
  store.claimable = [...allOps];

  store.stepProofJob = () => {
    mono += 100;
    return step('active');
  };

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    maxHeldProofs: 3,
    concurrency: 4,
    pageSize: 10,
    proofSliceMs: 50,
    publish: async () => {},
    monotonic: () => mono,
    now: () => clock.now,
  });

  // Pass 1: configured bound of 3 limits claims to 3 despite concurrency 4 and pageSize 10
  const pass1 = await worker.runPass();
  assert.equal(pass1.pending, 3);
  assert.equal(store.claims.length, 3, 'configured bound claims exactly 3 jobs');
  assert.equal(pass1.more, true);

  // Pass 2: capacity remains saturated
  const pass2 = await worker.runPass();
  assert.equal(pass2.pending, 3);
  assert.equal(store.claims.length, 3, 'no new claims while configured capacity of 3 is full');

  // Settle all 3 held jobs
  store.stepProofJob = () => {
    mono += 100;
    return step('ready');
  };

  // Pass 3: all 3 settle, releasing all capacity; remaining 3 queued jobs admitted and settled
  const pass3 = await worker.runPass();
  assert.equal(pass3.settled, 6);
  assert.equal(pass3.pending, 0);
  assert.equal(store.claims.length, 6, 'remaining 3 jobs admitted and settled');
});

test('maxHeldProofs validation accepts [1, 100] and rejects out-of-range or non-integers', () => {
  const store = new FakeStore({ now: 0 });
  for (const valid of [1, 2, 8, 50, 100]) {
    assert.doesNotThrow(() => new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publish: async () => {},
      maxHeldProofs: valid,
    }));
  }

  for (const bad of [0, -1, -100, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        publish: async () => {},
        maxHeldProofs: bad as number,
      }),
      RangeError,
    );
  }
});

test('adversarial oversized page detects outer reservation check and bounds concurrent claims to maxHeldProofs', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  const ops = [1, 2, 3, 4].map((i) => {
    const hex = String(i).padStart(12, '0');
    return {
      gameId: `018f2780-0000-7000-8000-${hex}`,
      operationId: `018f2780-0000-7000-9000-${hex}`,
      generation: '0',
    };
  });
  const [OP1, OP2] = ops.map((o) => o.operationId) as [string, string, string, string];

  const requestedLimits: number[] = [];
  // Return an adversarial oversized page exceeding the requested limit.
  store.listClaimableAdjudications = async (limit = 20) => {
    requestedLimits.push(limit);
    return [...ops];
  };

  const claimBarrier = createBarrier();
  const enteredClaims: string[] = [];
  let activeClaims = 0;
  let maxActiveClaims = 0;
  const origClaim = store.claimAdjudication.bind(store);
  store.claimAdjudication = async (params) => {
    enteredClaims.push(params.operationId);
    activeClaims += 1;
    if (activeClaims > maxActiveClaims) {
      maxActiveClaims = activeClaims;
    }
    try {
      if (params.operationId === OP1 || params.operationId === OP2) {
        await claimBarrier.promise;
      }
      return await origClaim(params);
    } finally {
      activeClaims -= 1;
    }
  };
  store.stepProofJob = (_opId, budget) => step(budget === 0 ? 'active' : 'ready');

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    maxHeldProofs: 2,
    concurrency: 4,
    pageSize: 10,
    proofSliceMs: 50,
    publish: async () => {},
    now: () => clock.now,
  });

  let passPromise: Promise<unknown> | undefined;
  try {
    passPromise = worker.runPass();
    await pumpUntil(() => enteredClaims.length >= 2);
    // Give the remaining concurrent lanes turns to hit the outer reservation check while #inFlight is still empty.
    await pumpUntil(() => enteredClaims.length > 2, 5);

    assert.deepEqual(requestedLimits, [2], 'production query-limit contract requests free capacity');
    assert.deepEqual(enteredClaims, [OP1, OP2], 'outer reservation check skips OP3 and OP4 before claiming');
    assert.equal(maxActiveClaims, 2, 'concurrent claims never exceed maxHeldProofs');

    claimBarrier.resolve();
    const pass = await passPromise;
    assert.deepEqual(pass, { settled: 2, released: 0, skipped: 2, failed: 0, pending: 0, more: false });
    assert.deepEqual(store.claims.map((c) => c.operationId), [OP1, OP2]);
  } finally {
    claimBarrier.resolve();
    try { await passPromise; } catch {}
    await worker.stop();
  }
});

test('adversarial oversized page detects missing reservation transfer while a held proof executes', async () => {
  const clock = { now: 1_000_000 };
  const store = new FakeStore(clock);
  const ops = [1, 2, 3].map((i) => {
    const hex = String(i).padStart(12, '0');
    return {
      gameId: `018f2780-0000-7000-8000-${hex}`,
      operationId: `018f2780-0000-7000-9000-${hex}`,
      generation: '0',
    };
  });
  const [OP1, OP2, OP3] = ops.map((o) => o.operationId) as [string, string, string];

  const requestedLimits: number[] = [];
  store.listClaimableAdjudications = async (limit = 20) => {
    requestedLimits.push(limit);
    return [...ops];
  };

  const op1InCreate = createBarrier();
  const op1ReleaseCreate = createBarrier();
  const origCreate = store.createProofJob.bind(store);
  store.createProofJob = async (gameId, operationId) => {
    if (operationId === OP1) {
      op1InCreate.resolve();
      await op1ReleaseCreate.promise;
    }
    return origCreate(gameId, operationId);
  };

  const origClaim = store.claimAdjudication.bind(store);
  store.claimAdjudication = async (params) => {
    if (params.operationId === OP2) {
      await op1InCreate.promise;
    }
    return origClaim(params);
  };

  store.stepProofJob = (_opId, budget) => step(budget === 0 ? 'active' : 'ready');

  const settledOps: string[] = [];
  const origSettle = store.settleAdjudication.bind(store);
  store.settleAdjudication = async (params) => {
    const receipt = await origSettle(params);
    settledOps.push(params.operationId);
    return receipt;
  };

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    maxHeldProofs: 2,
    concurrency: 2,
    pageSize: 10,
    proofSliceMs: 50,
    publish: async () => {},
    now: () => clock.now,
  });

  let passPromise: Promise<unknown> | undefined;
  try {
    passPromise = worker.runPass();
    const op3SettledWhileOp1Held = await pumpUntil(() => settledOps.includes(OP3), 30);
    assert.equal(
      op3SettledWhileOp1Held,
      true,
      'OP3 must claim and settle using the freed slot while OP1 holds its transferred #inFlight slot',
    );
    assert.equal(settledOps.includes(OP1), false, 'OP1 is still paused inside #continue');

    op1ReleaseCreate.resolve();
    const pass = await passPromise;
    assert.deepEqual(requestedLimits, [2]);
    assert.deepEqual(pass, { settled: 3, released: 0, skipped: 0, failed: 0, pending: 0, more: false });
    assert.deepEqual(settledOps, [OP2, OP3, OP1]);
  } finally {
    op1InCreate.resolve();
    op1ReleaseCreate.resolve();
    try { await passPromise; } catch {}
    await worker.stop();
  }
});

test('slot remains usable after failed or interrupted claims', async () => {
  // Scenario A: Conflict and failed claims release their reserved slots for subsequent operations on the page.
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    const ops = [1, 2, 3, 4].map((i) => {
      const hex = String(i).padStart(12, '0');
      return {
        gameId: `018f2780-0000-7000-8000-${hex}`,
        operationId: `018f2780-0000-7000-9000-${hex}`,
        generation: '0',
      };
    });
    const [OP1, OP2, OP3, OP4] = ops.map((o) => o.operationId) as [string, string, string, string];

    const requestedLimits: number[] = [];
    store.listClaimableAdjudications = async (limit = 20) => {
      requestedLimits.push(limit);
      return [...ops];
    };

    const origClaim = store.claimAdjudication.bind(store);
    store.claimAdjudication = async (params) => {
      if (params.operationId === OP1) {
        throw new AdjudicationConflictError('claimed elsewhere');
      }
      if (params.operationId === OP2) {
        throw new Error('connection reset');
      }
      return origClaim(params);
    };

    let op3InCreateEntered = false;
    const op3ReleaseCreate = createBarrier();
    const origCreate = store.createProofJob.bind(store);
    store.createProofJob = async (gameId, operationId) => {
      if (operationId === OP3) {
        op3InCreateEntered = true;
        await op3ReleaseCreate.promise;
      }
      return origCreate(gameId, operationId);
    };

    store.stepProofJob = (_opId, budget) => step(budget === 0 ? 'active' : 'ready');

    const settledOps: string[] = [];
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      settledOps.push(params.operationId);
      return receipt;
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      maxHeldProofs: 2,
      concurrency: 2,
      pageSize: 10,
      proofSliceMs: 50,
      publish: async () => {},
      now: () => clock.now,
    });

    let passPromise: Promise<unknown> | undefined;
    try {
      passPromise = worker.runPass();
      const ready = await pumpUntil(() => op3InCreateEntered && settledOps.includes(OP4), 30);
      assert.equal(ready, true, 'OP3 and OP4 must claim after OP1 conflict and OP2 claim failure');

      op3ReleaseCreate.resolve();
      const pass = await passPromise;
      assert.deepEqual(requestedLimits, [2]);
      assert.deepEqual(pass, { settled: 2, released: 0, skipped: 1, failed: 1, pending: 0, more: false });
      assert.deepEqual(settledOps, [OP4, OP3]);
    } finally {
      op3ReleaseCreate.resolve();
      try { await passPromise; } catch {}
      await worker.stop();
    }
  }

  // Scenario B: Claims interrupted by stop() leave full maxHeldProofs capacity usable after restart.
  {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    const ops = [1, 2, 3, 4].map((i) => {
      const hex = String(i).padStart(12, '0');
      return {
        gameId: `018f2780-0000-7000-8000-${hex}`,
        operationId: `018f2780-0000-7000-9000-${hex}`,
        generation: '0',
      };
    });
    const [OP1, OP2, OP3, OP4] = ops.map((o) => o.operationId) as [string, string, string, string];

    const requestedLimits: number[] = [];
    let passIndex = 0;
    store.listClaimableAdjudications = async (limit = 20) => {
      requestedLimits.push(limit);
      passIndex += 1;
      return passIndex === 1 ? [ops[0]!, ops[1]!, ops[2]!] : [ops[2]!, ops[3]!];
    };

    const claimBarrier = createBarrier();
    const interruptedClaims: string[] = [];
    const origClaim = store.claimAdjudication.bind(store);
    store.claimAdjudication = async (params) => {
      if (params.operationId === OP1 || params.operationId === OP2) {
        interruptedClaims.push(params.operationId);
        await claimBarrier.promise;
      }
      return origClaim(params);
    };
    store.stepProofJob = (_opId, budget) => step(budget === 0 ? 'active' : 'ready');

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      maxHeldProofs: 2,
      concurrency: 2,
      pageSize: 10,
      proofSliceMs: 50,
      publish: async () => {},
      now: () => clock.now,
    });

    let pass1Promise: Promise<unknown> | undefined;
    let stopPromise: Promise<void> | undefined;
    try {
      pass1Promise = worker.runPass();
      await pumpUntil(() => interruptedClaims.length === 2);

      stopPromise = worker.stop();
      claimBarrier.resolve();
      const [pass1] = await Promise.all([pass1Promise, stopPromise]);
      assert.deepEqual(pass1, { settled: 0, released: 0, skipped: 2, failed: 0, pending: 0, more: false });
      assert.equal(store.settles.length, 0);

      worker.start();
      const pass2 = await worker.runPass();
      assert.deepEqual(requestedLimits, [2, 2], 'full maxHeldProofs capacity remains available after interrupted claims');
      assert.deepEqual(pass2, { settled: 2, released: 0, skipped: 0, failed: 0, pending: 0, more: true });
      assert.deepEqual(store.settles.map((s) => s.operationId).sort(), [OP3, OP4]);
    } finally {
      try {
        claimBarrier.resolve();
        try { await pass1Promise; } catch {}
        try { await stopPromise; } catch {}
        await worker.stop();
      } finally {
        mock.timers.reset();
      }
    }
  }
});

test('a hung publisher retries the same head after restart and ignores old completion', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const OTHER_GAME = '018f2780-0000-7000-8000-0000000000a1';
  const OTHER_OP = '018f2780-0000-7000-8000-0000000000a2';
  const OP_2 = '018f2780-0000-7000-8000-000000000012';
  const clock = { now: 1_000_000 };
  let mono = 0;
  const store = new FakeStore(clock);
  store.completion = 'terminal';
  store.claimable = [
    { gameId: GAME, operationId: OP, generation: '0' },
    { gameId: OTHER_GAME, operationId: OTHER_OP, generation: '0' },
  ];
  store.stepProofJob = () => step('ready');

  const firstGamePublishBarrier = createBarrier();
  let firstSignal: AbortSignal | undefined;
  let lateFlag = false;
  const invokedOps: string[] = [];
  const completedOps: string[] = [];
  const gameInvokedOps: string[] = [];
  const gameCompletedOps: string[] = [];

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    concurrency: 2,
    publishWaitMs: 20,
    publish: async (change, signal) => {
      if (change.kind !== 'settled') return;
      const opId = change.receipt.operationId;
      invokedOps.push(opId);
      if (change.gameId === GAME) {
        gameInvokedOps.push(opId);
      }
      if (change.gameId === GAME && opId === OP && gameInvokedOps.length === 1) {
        firstSignal = signal;
        await firstGamePublishBarrier.promise;
        lateFlag = true;
        return;
      }
      completedOps.push(opId);
      if (change.gameId === GAME) {
        gameCompletedOps.push(opId);
      }
    },
    monotonic: () => mono,
    now: () => clock.now,
  });

  let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
  let pass2Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
  try {
    let pass1Done = false;
    pass1Promise = worker.runPass().then((res) => {
      pass1Done = true;
      return res;
    });

    const otherPublishedBeforeTimeout = await pumpUntil(
      () => gameInvokedOps.includes(OP) && completedOps.includes(OTHER_OP),
    );
    assert.equal(
      otherPublishedBeforeTimeout,
      true,
      'first GAME notice is invoked and OTHER_GAME notice completes before publishWaitMs timer expires',
    );
    assert.equal(pass1Done, false, 'pass 1 waits up to publishWaitMs while first GAME notice is hung');

    mock.timers.tick(20);
    const pass1ResolvedAfterTick = await pumpUntil(() => pass1Done);
    assert.equal(pass1ResolvedAfterTick, true, 'first pass resolves after publishWaitMs despite hung barrier');
    assert.equal(firstSignal?.aborted, true, 'first signal aborted immediately after pass1 timeout');
    const pass1 = await pass1Promise;
    assert.equal(pass1.settled, 2);
    assert.equal(pass1.failed, 0);
    assert.equal(pass1.pending, 0);
    assert.equal(worker.unpublishedCount, 1);

    // Queue another distinct GAME operation while the first notice drainer remains hung.
    store.claimable = [{ gameId: GAME, operationId: OP_2, generation: '2' }];
    let pass2Done = false;
    pass2Promise = worker.runPass().then((res) => {
      pass2Done = true;
      return res;
    });
    const pass2Resolved = await pumpUntil(() => pass2Done);
    assert.equal(pass2Resolved, true, 'second pass resolves without starting a duplicate drainer wait');
    const pass2 = await pass2Promise;
    assert.equal(pass2.settled, 1);
    assert.equal(pass2.failed, 1);
    assert.equal(pass2.pending, 0);
    assert.equal(worker.unpublishedCount, 2);
    assert.deepEqual(
      gameInvokedOps,
      [OP],
      'active drainer is retained without duplicating the hung callback or invoking the newer notice',
    );
    assert.deepEqual(invokedOps, [OP, OTHER_OP]);

    // Stop while the first barrier is still unresolved, then restart without ticking the scheduled timer.
    await worker.stop();
    worker.start();

    // Advance injected monotonic clock by 1_000 and explicitly run pass3 while original barrier still unresolved.
    mono += 1_000;
    const pass3 = await worker.runPass();
    assert.equal(pass3.settled, 0);
    assert.equal(pass3.failed, 0);
    assert.equal(pass3.pending, 0);
    assert.equal(worker.unpublishedCount, 0);
    assert.deepEqual(gameInvokedOps, [OP, OP, OP_2], 'invoked GAME sequence [OP,OP,OP_2]');
    assert.deepEqual(gameCompletedOps, [OP, OP_2], 'completed GAME [OP,OP_2]');
    assert.deepEqual(invokedOps, [OP, OTHER_OP, OP, OP_2]);

    // Only after successful retry resolve old barrier, pump microtasks and assert late flag and that invocation/order/empty queue have not changed.
    firstGamePublishBarrier.resolve();
    const pumped = await pumpUntil(() => lateFlag);
    assert.equal(pumped, true);
    assert.equal(lateFlag, true);
    assert.deepEqual(gameInvokedOps, [OP, OP, OP_2]);
    assert.deepEqual(gameCompletedOps, [OP, OP_2]);
    assert.equal(worker.unpublishedCount, 0);
    assert.deepEqual(invokedOps, [OP, OTHER_OP, OP, OP_2]);
  } finally {
    try {
      firstGamePublishBarrier.resolve();
      try { await pass1Promise; } catch {}
      try { await pass2Promise; } catch {}
      await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('sync throw and rejected publish promise retain same FIFO head, apply capped exponential backoff, and reset on delivery', async () => {
  const OP_1 = '018f2780-0000-7000-8000-000000000e01';
  const OP_2 = '018f2780-0000-7000-8000-000000000e02';
  const OP_3 = '018f2780-0000-7000-8000-000000000e03';
  const clock = { now: 1_000_000 };
  let mono = 0;
  const store = new FakeStore(clock);
  store.completion = 'terminal';
  store.claimable = [{ gameId: GAME, operationId: OP_1, generation: '0' }];
  store.stepProofJob = () => step('ready');

  const modes: Array<'sync-throw' | 'reject' | 'ok'> = ['sync-throw', 'reject', 'reject', 'reject', 'ok', 'ok', 'reject', 'ok'];
  const invokedOps: string[] = [];
  const deliveredOps: string[] = [];

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    pollMs: 100,
    maxBackoffMs: 500,
    publish: (change) => {
      assert.equal(change.kind, 'settled');
      invokedOps.push(change.receipt.operationId);
      const mode = modes.shift() ?? 'ok';
      if (mode === 'sync-throw') {
        throw new Error('sync publish failure');
      }
      if (mode === 'reject') {
        return Promise.reject(new Error('async publish rejection'));
      }
      deliveredOps.push(change.receipt.operationId);
      return Promise.resolve();
    },
    now: () => clock.now,
    monotonic: () => mono,
  });

  // Pass 1: OP_1 settles, publish throws synchronously -> retryCount=1, retryAtMono=mono+200
  const pass1 = await worker.runPass();
  assert.equal(pass1.settled, 1);
  assert.equal(worker.unpublishedCount, 1);
  assert.deepEqual(invokedOps, [OP_1]);

  // Queue OP_2 behind OP_1 while backed off; immediate pass before retryAtMono must not retry OP_1 or bypass to OP_2
  store.claimable = [{ gameId: GAME, operationId: OP_2, generation: '1' }];
  mono += 199;
  const pass2 = await worker.runPass();
  assert.equal(pass2.settled, 1);
  assert.equal(worker.unpublishedCount, 2);
  assert.deepEqual(invokedOps, [OP_1], 'backed-off FIFO head is neither retried early nor bypassed by OP_2');

  // At +200ms (due), OP_1 retries and rejects asynchronously -> retryCount=2, retryAtMono=mono+400
  mono += 1;
  await worker.runPass();
  assert.deepEqual(invokedOps, [OP_1, OP_1]);
  assert.deepEqual(deliveredOps, []);

  // Before +400ms, no retry
  mono += 399;
  await worker.runPass();
  assert.deepEqual(invokedOps, [OP_1, OP_1]);

  // At +400ms, OP_1 retries and rejects -> retryCount=3, delay capped at maxBackoffMs (500, not 800)
  mono += 1;
  await worker.runPass();
  assert.deepEqual(invokedOps, [OP_1, OP_1, OP_1]);

  // Verify cap at 500ms (not 800ms): at +499ms no retry, at +500ms retries
  mono += 499;
  await worker.runPass();
  assert.deepEqual(invokedOps, [OP_1, OP_1, OP_1]);
  mono += 1;
  await worker.runPass();
  assert.deepEqual(invokedOps, [OP_1, OP_1, OP_1, OP_1]);

  // At +500ms, OP_1 succeeds and OP_2 drains immediately behind it in strict FIFO order
  mono += 500;
  await worker.runPass();
  assert.deepEqual(deliveredOps, [OP_1, OP_2]);
  assert.equal(worker.unpublishedCount, 0);

  // Backoff reset check: a fresh failure on OP_3 starts back at 200ms (retryCount=1), not capped 500ms
  store.claimable = [{ gameId: GAME, operationId: OP_3, generation: '2' }];
  await worker.runPass();
  assert.deepEqual(invokedOps.slice(-1), [OP_3]);
  assert.equal(worker.unpublishedCount, 1);

  mono += 199;
  await worker.runPass();
  assert.equal(worker.unpublishedCount, 1, 'not retried at +199ms');

  mono += 1;
  await worker.runPass();
  assert.deepEqual(deliveredOps, [OP_1, OP_2, OP_3], 'retried at +200ms after backoff reset');
  assert.equal(worker.unpublishedCount, 0);
});

test('publication backoff uses monotonic time across forward and backward wall jumps, expires cleanly, and resets on delivery', async () => {
  // Part A: Backward wall jump cannot stall FIFO head or block clock release past monotonic backoff
  {
    const OP_1 = '018f2780-0000-7000-8000-000000000f01';
    const OP_2 = '018f2780-0000-7000-8000-000000000f02';
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP_1, generation: '0' }];
    store.stops = [];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      if (params.operationId === OP_1) {
        store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      }
      return receipt;
    };

    let rejectOnce = true;
    const published: AdjudicationChange[] = [];
    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      pollMs: 100,
      maxBackoffMs: 500,
      publish: (change) => {
        if (rejectOnce) {
          rejectOnce = false;
          return Promise.reject(new Error('transient reject'));
        }
        published.push(change);
        if (change.kind === 'released') store.stops = [];
        return Promise.resolve();
      },
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass1 = await worker.runPass();
    assert.equal(pass1.settled, 1);
    assert.equal(pass1.released, 0, 'release blocked while OP_1 settlement notice unpublished');
    assert.equal(worker.unpublishedCount, 1);
    assert.equal(store.releases.length, 0);

    // Queue OP_2 behind OP_1, jump wall clock backward by 1_000_000ms, and advance monotonic time by exact 200ms backoff
    store.claimable = [{ gameId: GAME, operationId: OP_2, generation: '1' }];
    store.completion = 'terminal';
    clock.now -= 1_000_000;
    mono += 200;

    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 1);
    assert.equal(pass2.released, 1, 'OP_1 drained and released despite 1_000s backward wall jump');
    assert.equal(worker.unpublishedCount, 0);
    assert.equal(store.releases.length, 1);
    assert.deepEqual(
      published.map((c) => (c.kind === 'settled' ? `settled:${c.receipt.operationId}` : `released:${c.receipt.releaseRequestId}`)),
      [`settled:${OP_1}`, `settled:${OP_2}`, `released:${stopReleaseRequestId(OP_1)}`],
    );
  }

  // Part B: Forward wall jump cannot trigger premature retry before monotonic backoff elapses; resets on delivery
  {
    const OP_1 = '018f2780-0000-7000-8000-000000000f03';
    const OP_2 = '018f2780-0000-7000-8000-000000000f04';
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'terminal';
    store.claimable = [{ gameId: GAME, operationId: OP_1, generation: '0' }];
    store.stepProofJob = () => step('ready');

    const modes: Array<'sync-throw' | 'ok' | 'reject' | 'ok2'> = ['sync-throw', 'ok', 'reject', 'ok2'];
    const invokedOps: string[] = [];
    const deliveredOps: string[] = [];
    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      pollMs: 100,
      maxBackoffMs: 500,
      publish: (change) => {
        assert.equal(change.kind, 'settled');
        invokedOps.push(change.receipt.operationId);
        const mode = modes.shift() ?? 'ok';
        if (mode === 'sync-throw') throw new Error('sync throw');
        if (mode === 'reject') return Promise.reject(new Error('async reject'));
        deliveredOps.push(change.receipt.operationId);
        return Promise.resolve();
      },
      monotonic: () => mono,
      now: () => clock.now,
    });

    await worker.runPass();
    assert.deepEqual(invokedOps, [OP_1]);
    assert.equal(worker.unpublishedCount, 1);

    // Wall jumps forward 1_000_000ms while only 199ms monotonic time elapsed -> must NOT retry early
    clock.now += 1_000_000;
    mono += 199;
    await worker.runPass();
    assert.deepEqual(invokedOps, [OP_1], 'forward wall jump did not trigger premature retry at mono +199ms');
    assert.equal(worker.unpublishedCount, 1);

    // Advancing the final 1ms monotonic reaches 200ms backoff and delivers OP_1, resetting backoff
    mono += 1;
    await worker.runPass();
    assert.deepEqual(deliveredOps, [OP_1]);
    assert.equal(worker.unpublishedCount, 0);

    // Next failure on OP_2 starts fresh at 200ms monotonic delay even with another wall jump
    store.claimable = [{ gameId: GAME, operationId: OP_2, generation: '1' }];
    await worker.runPass();
    assert.deepEqual(invokedOps, [OP_1, OP_1, OP_2]);
    assert.equal(worker.unpublishedCount, 1);

    clock.now += 1_000_000;
    mono += 199;
    await worker.runPass();
    assert.deepEqual(invokedOps, [OP_1, OP_1, OP_2], 'reset backoff not bypassed by forward wall jump');

    mono += 1;
    await worker.runPass();
    assert.deepEqual(deliveredOps, [OP_1, OP_2]);
    assert.equal(worker.unpublishedCount, 0);
  }

  // Part C: Timeout backoff also uses measured monotonic time across wall jumps
  {
    mock.timers.enable({ apis: ['setTimeout'] });
    let worker: AdjudicationWorker | undefined;
    let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
    const hungBarrier = createBarrier();
    try {
      const OP_1 = '018f2780-0000-7000-8000-000000000f05';
      const clock = { now: 1_000_000 };
      let mono = 0;
      const store = new FakeStore(clock);
      store.completion = 'terminal';
      store.claimable = [{ gameId: GAME, operationId: OP_1, generation: '0' }];
      store.stepProofJob = () => step('ready');

      let attempt = 0;
      const deliveredOps: string[] = [];
      worker = new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        pollMs: 100,
        maxBackoffMs: 500,
        publishWaitMs: 20,
        publish: async (change) => {
          attempt += 1;
          if (attempt === 1) {
            await hungBarrier.promise;
            return;
          }
          if (change.kind === 'settled') deliveredOps.push(change.receipt.operationId);
        },
        monotonic: () => mono,
        now: () => clock.now,
      });

      let pass1Done = false;
      pass1Promise = worker.runPass().then((r) => {
        pass1Done = true;
        return r;
      });
      await pumpUntil(() => attempt === 1);
      mock.timers.tick(20);
      await pumpUntil(() => pass1Done);
      await pass1Promise;
      assert.equal(worker.unpublishedCount, 1);

      // Forward wall jump with only 199ms monotonic elapsed must not retry timeout yet
      clock.now += 1_000_000;
      mono += 199;
      await worker.runPass();
      assert.equal(attempt, 1, 'timeout backoff did not retry early on forward wall jump');

      // Reaches 200ms monotonic -> retries and succeeds
      mono += 1;
      await worker.runPass();
      assert.equal(attempt, 2);
      assert.deepEqual(deliveredOps, [OP_1]);
      assert.equal(worker.unpublishedCount, 0);
    } finally {
      hungBarrier.resolve();
      try { await pass1Promise; } catch {}
      if (worker) await worker.stop();
      mock.timers.reset();
    }
  }
});

test('gateway wall far ahead and far behind DB epoch still performs live proof, renews, and settles at normal now', async () => {
  // Part A: Gateway wall 1 hour AHEAD of DB epoch
  {
    const dbNow = 1_000_000;
    const clock = { now: dbNow + 3_600_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'terminal';
    let remainingSlices = 3;
    store.stepProofJob = (_op, budget) => {
      if (budget > 0) {
        mono += 300;
        remainingSlices -= 1;
      }
      return step(remainingSlices > 0 ? 'active' : 'ready');
    };
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(dbNow + params.leaseMs),
        leaseRemainingMs: params.leaseMs,
        capability: Buffer.alloc(32, 7),
      });
    };
    store.renewAdjudication = async (params) => {
      store.renewals.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.grant.gameId,
        operationId: params.grant.operationId,
        claimId: params.grant.claimId,
        executorId: params.grant.executorId,
        generation: params.grant.generation,
        leaseUntil: new Date(dbNow + mono + params.extensionMs),
        leaseRemainingMs: params.extensionMs,
        capability: params.grant.capabilityForQuery(),
      });
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(pass.settled, 1, 'live proof completes even with gateway wall 1h ahead of DB');
    assert.ok(store.renewals.length >= 1, 'renewed based on monotonic deadline');
    assert.equal(store.settles[0]!.resolutionAt, clock.now, 'game event at still uses normal now source');
  }

  // Part B: Gateway wall 1 hour BEHIND DB epoch (renews while live, expires when monotonic deadline lapses)
  {
    const dbNow = 10_000_000;
    const clock = { now: dbNow - 3_600_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'terminal';
    let stepCount = 0;
    store.stepProofJob = (_op, budget) => {
      if (budget > 0) {
        stepCount += 1;
        mono += stepCount === 1 ? 600 : 1_200; // step 1 triggers renewal due (>500ms); step 2 exceeds 1000ms without renewal
      }
      return step(stepCount >= 2 ? 'ready' : 'active');
    };
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(dbNow + params.leaseMs),
        leaseRemainingMs: params.leaseMs,
        capability: Buffer.alloc(32, 7),
      });
    };
    let renewCalls = 0;
    store.renewAdjudication = async () => {
      renewCalls += 1;
      throw new Error('transient outage');
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(renewCalls, 1, 'attempted renewal at half-lease despite gateway wall 1h behind DB');
    assert.equal(pass.settled, 0, 'did not settle after monotonic lease expired despite gateway wall behind DB');
    assert.equal(pass.skipped, 1);
    assert.equal(store.settles.length, 0);
  }
});

test('local wall clock jump forward or backward cannot extend or prematurely expire lease deadline', async () => {
  // Part A: Wall clock jump BACKWARD cannot extend an expired monotonic lease
  {
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(clock.now + params.leaseMs),
        leaseRemainingMs: params.leaseMs,
        capability: Buffer.alloc(32, 7),
      });
    };
    store.stepProofJob = (_op, budget) => {
      if (budget === 0) return step('active');
      clock.now -= 500_000; // Backward wall jump
      mono += 1_001; // Monotonic deadline exceeded
      return step('ready');
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(pass.settled, 0);
    assert.equal(pass.skipped, 1);
    assert.equal(store.settles.length, 0, 'backward wall jump could not extend expired monotonic lease');
  }

  // Part B: Wall clock jump FORWARD cannot falsely expire a live monotonic lease
  {
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'terminal';
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(clock.now + params.leaseMs),
        leaseRemainingMs: params.leaseMs,
        capability: Buffer.alloc(32, 7),
      });
    };
    store.stepProofJob = (_op, budget) => {
      if (budget === 0) return step('active');
      clock.now += 500_000; // Forward wall jump far past leaseUntil
      mono += 100; // Only 100ms of 1000ms monotonic lease elapsed
      return step('ready');
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(pass.settled, 1, 'forward wall jump could not falsely expire live monotonic lease');
    assert.equal(store.settles[0]!.resolutionAt, 1_500_000);
  }
});

test('delayed claim/renew replies and lost-response replay consume lease from request start and do not grant a full lease on replay', async () => {
  // Scenario A: Delayed claim response consumes lease; full-lease delay skips before proof
  {
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      mono += 1_000; // Reply arrives after entire 1000ms lease elapsed
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(clock.now + params.leaseMs),
        leaseRemainingMs: params.leaseMs,
        capability: Buffer.alloc(32, 7),
      });
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(pass.skipped, 1);
    assert.equal(store.calls.length, 0, 'expired delayed claim never creates or steps proof');
    assert.equal(store.settles.length, 0);
  }

  // Scenario B: Lost-response claim replay uses DB-measured remaining lease anchored to replay request start
  {
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    let claimAttempt = 0;
    store.claimAdjudication = async (params) => {
      claimAttempt += 1;
      store.claims.push(params);
      if (claimAttempt === 1) {
        mono += 400; // Attempt 1 committed on DB at mono ~0, reply lost at mono=400
        throw new Error('connection reset after commit');
      }
      // Replay starts at mono=400; DB sees 600ms remaining; reply delayed 200ms -> returns at mono=600
      mono += 200;
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: params.intent.claimId,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(clock.now + 600),
        leaseRemainingMs: 600,
        capability: params.intent.capability,
      });
    };
    let renewCalls = 0;
    store.renewAdjudication = async (params) => {
      renewCalls += 1;
      store.renewals.push(params);
      throw new Error('renew unavailable');
    };
    let stepCalls = 0;
    store.stepProofJob = (_op, budget) => {
      if (budget === 0) return step('active');
      stepCalls += 1;
      // Deadline is 400 + 600 = 1000 (not 400 + 1000 = 1400). Advance 400ms from 600 -> 1000 (expired!).
      mono += 400;
      return step('ready');
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(store.claims.length, 2);
    assert.equal(renewCalls, 1, 'remaining 400ms <= 500ms triggered renewal attempt');
    assert.equal(stepCalls, 1);
    assert.equal(pass.settled, 0, 'replay did not grant another full 1000ms lease');
    assert.equal(pass.skipped, 1);
    assert.equal(store.settles.length, 0);
  }

  // Scenario C: Delayed renewal reply consumes extension from renewal request start
  {
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.claimAdjudication = async (params) => {
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(clock.now + params.leaseMs),
        leaseRemainingMs: params.leaseMs,
        capability: Buffer.alloc(32, 7),
      });
    };
    store.renewAdjudication = async (params) => {
      store.renewals.push(params);
      mono += 400; // Renewal request started at mono=600, reply delayed until mono=1000 -> deadline=1600 (600ms left)
      return new AdjudicationClaimGrant({
        gameId: params.grant.gameId,
        operationId: params.grant.operationId,
        claimId: params.grant.claimId,
        executorId: params.grant.executorId,
        generation: params.grant.generation,
        leaseUntil: new Date(clock.now + params.extensionMs),
        leaseRemainingMs: params.extensionMs,
        capability: params.grant.capabilityForQuery(),
      });
    };
    let workSteps = 0;
    store.stepProofJob = (_op, budget) => {
      if (budget === 0) return step('active');
      workSteps += 1;
      // Slice 1 at mono=0 advances to 600 (triggers renewal); Slice 2 at mono=1000 advances by 600 -> 1600 (expired!)
      mono += 600;
      return step(workSteps >= 2 ? 'ready' : 'active');
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(store.renewals.length, 1);
    assert.equal(pass.settled, 0, 'delayed renewal reply left only 600ms, expiring at mono=1600');
    assert.equal(pass.skipped, 1);
    assert.equal(store.settles.length, 0);
  }
});

test('monotonic expiry cleans up failing renewal and prevents settlement even with local wall behind DB', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let worker: AdjudicationWorker | undefined;
  try {
    const t0 = Date.now();
    const dbEpoch = t0 + 3_600_000;
    let monoOffset = 0;
    const store = new FakeStore({ now: dbEpoch });
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(dbEpoch + params.leaseMs),
        leaseRemainingMs: params.leaseMs,
        capability: Buffer.alloc(32, 7),
      });
    };
    store.stepProofJob = (_op, budget) => {
      if (budget > 0) monoOffset += 1;
      return step('active');
    };
    let renewAttempts = 0;
    store.renewAdjudication = async () => {
      renewAttempts += 1;
      throw new Error('transient DB outage');
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 1,
      publish: async () => {},
      monotonic: () => monoOffset + (Date.now() - t0),
      now: () => Date.now(),
    });

    const pass1 = await worker.runPass();
    assert.equal(pass1.pending, 1);

    // Advance past half-lease (500ms): renewal fails transiently, job remains held during backoff
    mock.timers.tick(550);
    await pumpUntil(() => renewAttempts >= 1);
    assert.equal(store.calls.filter((c) => c === 'cancel').length, 0, 'live job retained on transient error before expiry');

    // Advance past monotonic deadline (1000ms total): cleanup cancels and evicts job
    mock.timers.tick(500);
    await pumpUntil(() => store.calls.filter((c) => c === 'cancel').length >= 1);
    assert.equal(store.calls.filter((c) => c === 'cancel').length, 1);
    assert.equal(store.calls.filter((c) => c === 'evict').length, 1);
    assert.equal(store.settles.length, 0);

    // Subsequent pass sees 0 pending and never settles
    store.stepProofJob = () => step('ready');
    const pass2 = await worker.runPass();
    assert.equal(pass2.pending, 0);
    assert.equal(pass2.settled, 0);
    assert.equal(store.settles.length, 0);
  } finally {
    try {
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('legacy grants lacking leaseRemainingMs use conservative request-start fallback without epoch assumptions', async () => {
  // Part A: Gateway wall far behind DB epoch
  {
    const dbNow = 50_000_000;
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'terminal';
    let remainingSlices = 2;
    store.stepProofJob = (_op, budget) => {
      if (budget > 0) {
        mono += 300;
        remainingSlices -= 1;
      }
      return step(remainingSlices > 0 ? 'active' : 'ready');
    };
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(dbNow + params.leaseMs),
        capability: Buffer.alloc(32, 7),
      });
    };
    store.renewAdjudication = async (params) => {
      store.renewals.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.grant.gameId,
        operationId: params.grant.operationId,
        claimId: params.grant.claimId,
        executorId: params.grant.executorId,
        generation: params.grant.generation,
        leaseUntil: new Date(dbNow + params.extensionMs),
        capability: params.grant.capabilityForQuery(),
      });
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(pass.settled, 1, 'legacy grant settles when wall is behind DB');
    assert.equal(store.settles[0]!.resolutionAt, clock.now);
  }

  // Part B: Gateway wall far ahead of DB epoch
  {
    const dbNow = 1_000_000;
    const clock = { now: 50_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'terminal';
    let remainingSlices = 2;
    store.stepProofJob = (_op, budget) => {
      if (budget > 0) {
        mono += 300;
        remainingSlices -= 1;
      }
      return step(remainingSlices > 0 ? 'active' : 'ready');
    };
    store.claimAdjudication = async (params) => {
      store.claims.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: CLAIM,
        executorId: params.executorId,
        generation: '1',
        leaseUntil: new Date(dbNow + params.leaseMs),
        capability: Buffer.alloc(32, 7),
      });
    };
    store.renewAdjudication = async (params) => {
      store.renewals.push(params);
      return new AdjudicationClaimGrant({
        gameId: params.grant.gameId,
        operationId: params.grant.operationId,
        claimId: params.grant.claimId,
        executorId: params.grant.executorId,
        generation: params.grant.generation,
        leaseUntil: new Date(dbNow + params.extensionMs),
        capability: params.grant.capabilityForQuery(),
      });
    };

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 1_000,
      proofSliceMs: 10_000,
      publish: async () => {},
      monotonic: () => mono,
      now: () => clock.now,
    });

    const pass = await worker.runPass();
    assert.equal(pass.settled, 1, 'legacy grant settles when wall is ahead of DB');
    assert.equal(store.settles[0]!.resolutionAt, clock.now);
  }
});

/** A PG-shaped claim whose reply crosses the DB fence: granted with measured leaseRemainingMs, while `claimMs` of local time elapsed. */
function slowClaim(claimMs: number, renew: (store: FakeStore, params: RenewAdjudicationParams, mono: { now: number }) => Promise<AdjudicationClaimGrant>) {
  const h = harness((s) => { s.completion = 'terminal'; s.steps = ['ready']; });
  const { store, mono } = h;
  store.claimAdjudication = async (params) => {
    store.claims.push(params);
    mono.now += claimMs;
    return store.grant(h.clock.now + params.leaseMs, params.gameId, params.operationId, '1', params.leaseMs);
  };
  store.renewAdjudication = async (params) => {
    store.renewals.push(params);
    return renew(store, params, mono);
  };
  return h;
}

test('a PG-shaped claim reply slower than the lease is refreshed once under the same generation and then proven', async () => {
  const { store, worker } = slowClaim(30_000, async (s, p, mono) => {
    mono.now += 10;
    return s.grant(1_000_000 + p.extensionMs, p.grant.gameId, p.grant.operationId, p.grant.generation, p.extensionMs);
  });
  const pass = await worker.runPass();
  assert.deepEqual({ settled: pass.settled, skipped: pass.skipped }, { settled: 1, skipped: 0 });
  assert.equal(store.claims.length, 1);
  assert.equal(store.renewals.length, 1, 'exactly one bounded refresh');
  assert.equal(store.renewals[0]!.grant.generation, '1');
  assert.equal(store.renewals[0]!.grant.leaseRemainingMs, 30_000);
  assert.equal(store.settles.length, 1);
});

test('an unusable or late fenced refresh skips after at most one renewal and never proves', async () => {
  const cases: Array<[string, (s: FakeStore, p: RenewAdjudicationParams, m: { now: number }) => Promise<AdjudicationClaimGrant>]> = [
    ['late locally expired refresh', async (s, p, m) => { m.now += 30_000; return s.grant(1_000_000 + p.extensionMs, p.grant.gameId, p.grant.operationId, p.grant.generation, p.extensionMs); }],
    ['expired in DB', async () => { throw new AdjudicationClaimExpiredError('claim expired in DB'); }],
    ['other generation', async (s, p) => s.grant(1_000_000 + p.extensionMs, p.grant.gameId, p.grant.operationId, '2', p.extensionMs)],
    ['zero remaining on refresh', async (s, p) => s.grant(1_000_000, p.grant.gameId, p.grant.operationId, p.grant.generation, 0)],
  ];
  for (const [name, renew] of cases) {
    const { store, worker } = slowClaim(30_000, renew);
    const pass = await worker.runPass();
    assert.deepEqual({ skipped: pass.skipped, settled: pass.settled, failed: pass.failed }, { skipped: 1, settled: 0, failed: 0 }, name);
    assert.equal(store.renewals.length, 1, `${name}: no repeated renewal`);
    assert.ok(!store.calls.some((c) => c.startsWith('create')), `${name}: no proof job`);
    assert.equal(store.settles.length, 0, name);
  }

  // An initial grant already sampled with zero remaining skips immediately without refreshing.
  const { store, worker } = harness((s) => { s.completion = 'terminal'; });
  store.claimAdjudication = async (params) => {
    store.claims.push(params);
    return store.grant(1_000_000, params.gameId, params.operationId, '1', 0);
  };
  const pass = await worker.runPass();
  assert.deepEqual({ skipped: pass.skipped, settled: pass.settled }, { skipped: 1, settled: 0 });
  assert.equal(store.renewals.length, 0);
  assert.ok(!store.calls.some((c) => c.startsWith('create')));
});

test('stop() during the one refresh skips the claim without proving', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const { store, worker } = slowClaim(30_000, async (s, p, m) => {
    await blocked;
    m.now += 10;
    return s.grant(1_000_000 + p.extensionMs, p.grant.gameId, p.grant.operationId, p.grant.generation, p.extensionMs);
  });
  const pass = worker.runPass();
  await pumpUntil(() => store.renewals.length === 1);
  const stopping = worker.stop();
  release();
  const [result] = await Promise.all([pass, stopping]);
  assert.equal(result.skipped, 1);
  assert.ok(!store.calls.some((c) => c.startsWith('create')), 'halted refresh never starts a proof');
  assert.equal(store.settles.length, 0);
});

test('a lost-reply release retry is due on the monotonic clock, not the wall clock, and keeps its exact stop and request id', async () => {
  const { store, published, worker, clock, mono } = harness((s) => { s.completion = 'stopped'; s.releaseLostReplies = 1; });
  assert.equal((await worker.runPass()).settled, 1);
  clock.now -= 600_000; // wall jumps far backward; monotonic has not advanced
  assert.equal((await worker.runPass()).released, 0);
  assert.equal(store.releases.length, 1, 'backward wall jump does not make the retry due early');
  clock.now += 1_200_000; // wall jumps far forward; monotonic still has not advanced
  assert.equal((await worker.runPass()).released, 0);
  assert.equal(store.releases.length, 1, 'forward wall jump does not make the retry due early');
  clock.now = 400_000; // put wall back below original failure time / retry deadline before advancing monotonic
  mono.now += 1_000;
  assert.equal((await worker.runPass()).released, 1);
  assert.deepEqual(store.releases.map((r) => [r.releaseRequestId, r.expectedStopOperationId]), [[stopReleaseRequestId(OP), OP], [stopReleaseRequestId(OP), OP]]);
  await worker.runPass();
  assert.deepEqual(published.map((c) => c.kind), ['settled', 'released'], 'settled notice precedes the release notice (FIFO)');
});

test('the worker releases through releaseClocksForWorker when the store offers it, otherwise through releaseClocks', async () => {
  const { store, worker } = harness((s) => { s.completion = 'stopped'; });
  const viaWorker: string[] = [];
  store.releaseClocksForWorker = async (params) => {
    viaWorker.push(params.releaseRequestId);
    return { gameId: params.gameId, releaseRequestId: params.releaseRequestId, releaseSeq: 6 } as unknown as AdjudicationReleaseReceipt;
  };
  assert.equal((await worker.runPass()).released, 1);
  assert.deepEqual(viaWorker, [stopReleaseRequestId(OP)]);
  assert.equal(store.releases.length, 0, 'strict releaseClocks is not used by the worker');
});

function createDeferred(): { readonly promise: Promise<void>; resolve: () => void; reject: (err: unknown) => void } {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function captureLogger(errorLogs: Array<{ msg: string; fields?: LogFields }>): Logger {
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (msg, fields) => {
      errorLogs.push({ msg, fields });
    },
    child: () => logger,
  };
  return logger;
}

test('abort-ignoring publisher with long normal wait detaches on bounded shutdown grace, retains FIFO head, blocks clocks on delayed ack, and recovers safely', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const clock = { now: 1_000_000 };
  let mono = 0;
  const store = new FakeStore(clock);
  store.completion = 'stopped';
  store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
  store.stepProofJob = () => step('ready');
  const origSettle = store.settleAdjudication.bind(store);
  store.settleAdjudication = async (params) => {
    const receipt = await origSettle(params);
    store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
    return receipt;
  };

  const hungBarrier = createBarrier();
  let firstSignal: AbortSignal | undefined;
  let lateAckCompleted = false;
  let settledAttempts = 0;
  const published: AdjudicationChange[] = [];
  const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    publishWaitMs: 30_000,
    releaseGraceMs: 0,
    logger: captureLogger(errorLogs),
    publish: async (change, signal) => {
      if (change.kind === 'settled') {
        settledAttempts += 1;
        if (settledAttempts === 1) {
          firstSignal = signal;
          await hungBarrier.promise;
          lateAckCompleted = true;
          return;
        }
      }
      published.push(change);
      if (change.kind === 'released') store.stops = [];
    },
    monotonic: () => mono,
    now: () => clock.now,
  });

  let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
  let stopPromise: Promise<void> | undefined;
  try {
    let pass1Done = false;
    pass1Promise = worker.runPass().then((res) => {
      pass1Done = true;
      return res;
    });
    assert.equal(await pumpUntil(() => settledAttempts === 1), true);

    let stopResolved = false;
    stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });
    assert.equal(await pumpUntil(() => firstSignal?.aborted === true), true);
    assert.equal(stopResolved, false, 'stop() briefly waits up to shutdown grace for active publisher');

    // Bounded shutdown grace (150ms) gives a 100ms remote SETTLE cleanup window plus margin without waiting for publishWaitMs (30_000ms).
    mock.timers.tick(100);
    await yieldToLoop();
    assert.equal(stopResolved, false, 'stop() does not prematurely detach before the 150ms shutdown grace');
    mock.timers.tick(50);
    assert.equal(await pumpUntil(() => stopResolved && pass1Done), true);
    const pass1 = await pass1Promise;
    assert.equal(pass1.settled, 1);
    assert.equal(pass1.released, 0);
    assert.equal(worker.unpublishedCount, 1);
    assert.equal(store.releases.length, 0);
    assert.equal(published.length, 0);
    assert.equal(
      errorLogs.some((e) => e.fields?.['gameId'] === GAME && e.fields?.['publishShutdownGraceMs'] === 150),
      true,
    );

    // Delayed acknowledgment from the detached publisher cannot clear the FIFO head or release clocks.
    hungBarrier.resolve();
    assert.equal(await pumpUntil(() => lateAckCompleted), true);
    assert.equal(worker.unpublishedCount, 1);
    assert.equal(store.releases.length, 0);
    assert.equal(published.length, 0);

    // Restart recovers cleanly: retries retained FIFO head once and releases clocks only after delivery.
    worker.start();
    mono += 1_000;
    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 0);
    assert.equal(pass2.released, 1);
    assert.equal(worker.unpublishedCount, 0);
    assert.equal(store.releases.length, 1);
    assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
    assert.equal(settledAttempts, 2);
  } finally {
    try {
      hungBarrier.resolve();
      try { await pass1Promise; } catch {}
      try { await stopPromise; } catch {}
      await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('abort-ignoring publisher rejecting late after shutdown grace observes late rejection without releasing clocks', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const clock = { now: 1_000_000 };
  let mono = 0;
  const store = new FakeStore(clock);
  store.completion = 'stopped';
  store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
  store.stepProofJob = () => step('ready');
  const origSettle = store.settleAdjudication.bind(store);
  store.settleAdjudication = async (params) => {
    const receipt = await origSettle(params);
    store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
    return receipt;
  };

  const lateRejectDeferred = createDeferred();
  let settledAttempts = 0;
  let failures = 0;
  const published: AdjudicationChange[] = [];
  const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    publishWaitMs: 30_000,
    releaseGraceMs: 0,
    failuresCounter: { inc: (n = 1) => { failures += n; } },
    logger: captureLogger(errorLogs),
    publish: async (change) => {
      if (change.kind === 'settled') {
        settledAttempts += 1;
        if (settledAttempts === 1) {
          await lateRejectDeferred.promise;
          return;
        }
      }
      published.push(change);
      if (change.kind === 'released') store.stops = [];
    },
    monotonic: () => mono,
    now: () => clock.now,
  });

  let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
  let stopPromise: Promise<void> | undefined;
  try {
    let pass1Done = false;
    pass1Promise = worker.runPass().then((res) => {
      pass1Done = true;
      return res;
    });
    assert.equal(await pumpUntil(() => settledAttempts === 1), true);

    let stopResolved = false;
    stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });
    mock.timers.tick(150);
    assert.equal(await pumpUntil(() => stopResolved && pass1Done), true);
    assert.equal(failures, 0);
    assert.equal(worker.unpublishedCount, 1);
    assert.equal(store.releases.length, 0);

    // Late rejection after shutdown grace expired must be observed with requestId and without unhandled rejection.
    lateRejectDeferred.reject(new CommandOutcomeUnknownError('req-late-shutdown'));
    assert.equal(await pumpUntil(() => failures === 1), true);
    assert.equal(errorLogs.some((e) => e.fields?.['requestId'] === 'req-late-shutdown'), true);
    assert.equal(worker.unpublishedCount, 1);
    assert.equal(store.releases.length, 0);

    worker.start();
    mono += 1_000;
    const pass2 = await worker.runPass();
    assert.equal(pass2.released, 1);
    assert.equal(worker.unpublishedCount, 0);
    assert.equal(store.releases.length, 1);
    assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
  } finally {
    try {
      lateRejectDeferred.resolve();
      try { await pass1Promise; } catch {}
      try { await stopPromise; } catch {}
      await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('in-flight notice settling or reporting outcome_unknown within shutdown grace is not treated as cancelled and cleans up timers', async () => {
  // Part A: settles within shutdown grace -> acknowledged once only, no clock release during halt, released after start.
  {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    const inGraceBarrier = createBarrier();
    let settledAttempts = 0;
    let firstSignal: AbortSignal | undefined;
    const published: AdjudicationChange[] = [];
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publishWaitMs: 30_000,
      releaseGraceMs: 0,
      logger: captureLogger(errorLogs),
      publish: async (change, signal) => {
        if (change.kind === 'settled') {
          settledAttempts += 1;
          firstSignal = signal;
          await inGraceBarrier.promise;
        }
        published.push(change);
        if (change.kind === 'released') store.stops = [];
      },
      now: () => clock.now,
    });

    let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
    let stopPromise: Promise<void> | undefined;
    try {
      pass1Promise = worker.runPass();
      assert.equal(await pumpUntil(() => settledAttempts === 1), true);

      let stopResolved = false;
      stopPromise = worker.stop().then(() => {
        stopResolved = true;
      });
      assert.equal(await pumpUntil(() => firstSignal?.aborted === true), true);
      mock.timers.tick(10);
      assert.equal(stopResolved, false);

      inGraceBarrier.resolve();
      await stopPromise;
      await pass1Promise;
      assert.equal(worker.unpublishedCount, 0, 'settled notice acknowledged once');
      assert.equal(store.releases.length, 0, 'halted worker does not release clocks immediately');
      assert.deepEqual(published.map((c) => c.kind), ['settled']);

      // Advancing past shutdown grace and normal publishWaitMs fires no stale timeout timers.
      mock.timers.tick(30_000);
      await yieldToLoop();
      assert.equal(errorLogs.length, 0);

      worker.start();
      const pass2 = await worker.runPass();
      assert.equal(pass2.released, 1);
      assert.equal(settledAttempts, 1, 'acknowledged settled notice is never re-published');
      assert.equal(store.releases.length, 1);
      assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
    } finally {
      try {
        inGraceBarrier.resolve();
        try { await pass1Promise; } catch {}
        try { await stopPromise; } catch {}
        await worker.stop();
      } finally {
        mock.timers.reset();
      }
    }
  }

  // Part B: reports CommandOutcomeUnknownError within shutdown grace -> preserves FIFO head and requestId.
  {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    const deferred = createDeferred();
    let settledAttempts = 0;
    let failures = 0;
    let firstSignal: AbortSignal | undefined;
    const published: AdjudicationChange[] = [];
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publishWaitMs: 30_000,
      releaseGraceMs: 0,
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger: captureLogger(errorLogs),
      publish: async (change, signal) => {
        if (change.kind === 'settled') {
          settledAttempts += 1;
          if (settledAttempts === 1) {
            firstSignal = signal;
            await deferred.promise;
            return;
          }
        }
        published.push(change);
        if (change.kind === 'released') store.stops = [];
      },
      monotonic: () => mono,
      now: () => clock.now,
    });

    let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
    let stopPromise: Promise<void> | undefined;
    try {
      pass1Promise = worker.runPass();
      assert.equal(await pumpUntil(() => settledAttempts === 1), true);

      stopPromise = worker.stop();
      assert.equal(await pumpUntil(() => firstSignal?.aborted === true), true);
      mock.timers.tick(10);

      deferred.reject(new CommandOutcomeUnknownError('req-in-grace'));
      await stopPromise;
      await pass1Promise;
      assert.equal(failures, 1);
      assert.equal(errorLogs.some((e) => e.fields?.['requestId'] === 'req-in-grace'), true);
      assert.equal(worker.unpublishedCount, 1);
      assert.equal(store.releases.length, 0);

      mock.timers.tick(30_000);
      await yieldToLoop();
      assert.equal(errorLogs.some((e) => e.fields?.['publishShutdownGraceMs'] !== undefined), false);

      worker.start();
      mono += 1_000;
      const pass2 = await worker.runPass();
      assert.equal(pass2.released, 1);
      assert.equal(worker.unpublishedCount, 0);
      assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
    } finally {
      try {
        deferred.resolve();
        try { await pass1Promise; } catch {}
        try { await stopPromise; } catch {}
        await worker.stop();
      } finally {
        mock.timers.reset();
      }
    }
  }
});

test('normal publishWaitMs timeout remains intact without stop and clears timers on timely completion', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const clock = { now: 1_000_000 };
  let mono = 0;
  const store = new FakeStore(clock);
  store.completion = 'terminal';
  store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
  store.stepProofJob = () => step('ready');

  const firstBarrier = createBarrier();
  const secondBarrier = createBarrier();
  let attempts = 0;
  let firstSignal: AbortSignal | undefined;
  let secondSignal: AbortSignal | undefined;
  let firstLateCompleted = false;
  const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

  const worker = new AdjudicationWorker({
    store,
    executorId: EXECUTOR,
    publishWaitMs: 200,
    logger: captureLogger(errorLogs),
    publish: async (_change, signal) => {
      attempts += 1;
      if (attempts === 1) {
        firstSignal = signal;
        await firstBarrier.promise;
        firstLateCompleted = true;
        return;
      }
      secondSignal = signal;
      await secondBarrier.promise;
    },
    monotonic: () => mono,
    now: () => clock.now,
  });

  let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
  let pass2Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
  try {
    let pass1Done = false;
    pass1Promise = worker.runPass().then((res) => {
      pass1Done = true;
      return res;
    });
    assert.equal(await pumpUntil(() => attempts === 1), true);

    // Past shutdown grace (150ms) when NOT halting: normal publishWaitMs (200ms) remains intact.
    mock.timers.tick(150);
    await yieldToLoop();
    assert.equal(pass1Done, false);
    assert.equal(firstSignal?.aborted, false);

    mock.timers.tick(50);
    assert.equal(await pumpUntil(() => pass1Done), true);
    await pass1Promise;
    assert.equal(firstSignal?.aborted, true);
    assert.equal(worker.unpublishedCount, 1);

    firstBarrier.resolve();
    assert.equal(await pumpUntil(() => firstLateCompleted), true);

    mono += 1_000;
    pass2Promise = worker.runPass();
    assert.equal(await pumpUntil(() => attempts === 2), true);
    secondBarrier.resolve();
    await pass2Promise;
    assert.equal(worker.unpublishedCount, 0);

    // Normal timer was cleared on timely completion and never aborts the completed notice signal.
    const logCountAfterPass2 = errorLogs.length;
    mock.timers.tick(200);
    await yieldToLoop();
    assert.equal(secondSignal?.aborted, false);
    assert.equal(errorLogs.length, logCountAfterPass2);
  } finally {
    try {
      firstBarrier.resolve();
      secondBarrier.resolve();
      try { await pass1Promise; } catch {}
      try { await pass2Promise; } catch {}
      await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('0d89e712: expected cancellation by shutdown or publishWaitMs timeout does not increment failuresCounter or log duplicate errors', async () => {
  // Part A: clean shutdown cancellation (both AbortError and aborted command_expired) keeps failures=0 and errorLogs=0.
  for (const mode of ['abort-error', 'command-expired'] as const) {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    const entered = createBarrier();
    let settledAttempts = 0;
    let failures = 0;
    const published: AdjudicationChange[] = [];
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publishWaitMs: 30_000,
      releaseGraceMs: 0,
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger: captureLogger(errorLogs),
      publish: async (change, signal) => {
        if (change.kind === 'settled') {
          settledAttempts += 1;
          if (settledAttempts === 1) {
            await new Promise<void>((_resolve, reject) => {
              const onAbort = (): void => {
                if (mode === 'abort-error') {
                  reject(signal.reason);
                } else {
                  reject(new AuthorityError('command_expired', 'Forwarded command expired before execution.'));
                }
              };
              if (signal.aborted) {
                onAbort();
              } else {
                signal.addEventListener('abort', onAbort, { once: true });
              }
              entered.resolve();
            });
            return;
          }
        }
        published.push(change);
        if (change.kind === 'released') store.stops = [];
      },
      now: () => clock.now,
    });

    let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
    let stopPromise: Promise<void> | undefined;
    try {
      pass1Promise = worker.runPass();
      await entered.promise;

      stopPromise = worker.stop();
      await stopPromise;
      await pass1Promise;

      assert.equal(failures, 0, `${mode}: clean shutdown cancellation must not increment failuresCounter`);
      assert.equal(errorLogs.length, 0, `${mode}: clean shutdown cancellation must not log errors`);
      assert.equal(worker.unpublishedCount, 1, `${mode}: FIFO head must be retained`);
      assert.equal(store.releases.length, 0, `${mode}: clocks must not release while unpublished`);

      worker.start();
      const pass2 = await worker.runPass();
      assert.equal(pass2.released, 1);
      assert.equal(worker.unpublishedCount, 0);
      assert.equal(store.releases.length, 1);
      assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
      assert.equal(failures, 0);
      assert.equal(errorLogs.length, 0);
    } finally {
      try {
        try { await pass1Promise; } catch {}
        try { await stopPromise; } catch {}
        await worker.stop();
      } finally {
        mock.timers.reset();
      }
    }
  }

  // Part B: publishWaitMs timeout with abort-honoring publisher logs once without duplicate error or failuresCounter increment.
  for (const mode of ['abort-error', 'command-expired'] as const) {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_000_000 };
    let mono = 0;
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    const entered = createBarrier();
    let settledAttempts = 0;
    let failures = 0;
    const published: AdjudicationChange[] = [];
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publishWaitMs: 200,
      pollMs: 100,
      releaseGraceMs: 0,
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger: captureLogger(errorLogs),
      publish: async (change, signal) => {
        if (change.kind === 'settled') {
          settledAttempts += 1;
          if (settledAttempts === 1) {
            await new Promise<void>((_resolve, reject) => {
              const onAbort = (): void => {
                if (mode === 'abort-error') {
                  reject(signal.reason);
                } else {
                  reject(new AuthorityError('command_expired', 'Forwarded command expired before execution.'));
                }
              };
              if (signal.aborted) {
                onAbort();
              } else {
                signal.addEventListener('abort', onAbort, { once: true });
              }
              entered.resolve();
            });
            return;
          }
        }
        published.push(change);
        if (change.kind === 'released') store.stops = [];
      },
      monotonic: () => mono,
      now: () => clock.now,
    });

    let pass1Promise: ReturnType<AdjudicationWorker['runPass']> | undefined;
    try {
      pass1Promise = worker.runPass();
      await entered.promise;

      mock.timers.tick(200);
      await pass1Promise;
      await yieldToLoop();

      assert.equal(failures, 0, `${mode}: timeout cancellation must not increment failuresCounter`);
      assert.equal(errorLogs.length, 1, `${mode}: timeout must log exactly once without duplicate failure log`);
      assert.equal(errorLogs[0]!.fields?.['publishWaitMs'], 200);
      assert.equal(worker.unpublishedCount, 1);
      assert.equal(store.releases.length, 0);

      mono += 1_000;
      const pass2 = await worker.runPass();
      assert.equal(pass2.released, 1);
      assert.equal(worker.unpublishedCount, 0);
      assert.equal(store.releases.length, 1);
      assert.deepEqual(published.map((c) => c.kind), ['settled', 'released']);
    } finally {
      try {
        try { await pass1Promise; } catch {}
        await worker.stop();
      } finally {
        mock.timers.reset();
      }
    }
  }
});

test('0d89e712: genuine rejections and CommandOutcomeUnknownError preserve telemetry, FIFO head, and release safety', async () => {
  // Part A: genuine rejection even when signal.aborted is true increments failuresCounter and logs error.
  {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    const entered = createBarrier();
    let failures = 0;
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];

    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publishWaitMs: 30_000,
      releaseGraceMs: 0,
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger: captureLogger(errorLogs),
      publish: async (_change, signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('genuine transport failure')), { once: true });
          entered.resolve();
        });
      },
      now: () => clock.now,
    });

    try {
      const pass1 = worker.runPass();
      await entered.promise;
      await worker.stop();
      await pass1;

      assert.equal(failures, 1);
      assert.equal(errorLogs.length, 1);
      assert.equal(worker.unpublishedCount, 1);
      assert.equal(store.releases.length, 0);
    } finally {
      await worker.stop();
      mock.timers.reset();
    }
  }

  // Part B: non-aborted command_expired (e.g. forward timeout) is treated as genuine failure.
  {
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    let failures = 0;
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];
    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publishWaitMs: 30_000,
      releaseGraceMs: 0,
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger: captureLogger(errorLogs),
      publish: async () => {
        throw new AuthorityError('command_expired', 'Forwarded command expired before execution.');
      },
      now: () => clock.now,
    });

    try {
      await worker.runPass();
      assert.equal(failures, 1);
      assert.equal(errorLogs.length, 1);
      assert.equal(worker.unpublishedCount, 1);
      assert.equal(store.releases.length, 0);
    } finally {
      await worker.stop();
    }
  }

  // Part C: post-timeout CommandOutcomeUnknownError preserves requestId telemetry, failuresCounter, and FIFO safety.
  {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 1_000_000 };
    const store = new FakeStore(clock);
    store.completion = 'stopped';
    store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
    store.stepProofJob = () => step('ready');
    const origSettle = store.settleAdjudication.bind(store);
    store.settleAdjudication = async (params) => {
      const receipt = await origSettle(params);
      store.stops = [{ gameId: params.gameId, stopOperationId: params.operationId }];
      return receipt;
    };

    const entered = createBarrier();
    const deferred = createDeferred();
    let failures = 0;
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];
    const worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      publishWaitMs: 100,
      releaseGraceMs: 0,
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger: captureLogger(errorLogs),
      publish: async () => {
        entered.resolve();
        await deferred.promise;
      },
      now: () => clock.now,
    });

    try {
      const pass1 = worker.runPass();
      await entered.promise;
      mock.timers.tick(100);
      await pass1;
      assert.equal(failures, 0);
      assert.equal(errorLogs.length, 1);

      deferred.reject(new CommandOutcomeUnknownError('req-post-timeout-unknown'));
      assert.equal(await pumpUntil(() => failures === 1), true);
      assert.equal(errorLogs.filter((e) => e.fields?.['requestId'] === 'req-post-timeout-unknown').length, 1);
      assert.equal(errorLogs.length, 2, 'exactly one timeout log and one CommandOutcomeUnknownError log');
      assert.equal(worker.unpublishedCount, 1);
      assert.equal(store.releases.length, 0);
    } finally {
      deferred.resolve();
      await worker.stop();
      mock.timers.reset();
    }
  }
});

function createBoundedControllerTracker(maxJobs = 1) {
  const jobs = new Map<string, { generation: number; status: 'active' | 'cancelled' }>();
  const events: string[] = [];
  return {
    jobs,
    events,
    install(operationId: string, generation: number): void {
      if (!jobs.has(operationId) && jobs.size >= maxJobs) {
        throw new Error('Job controller at capacity');
      }
      if (!jobs.has(operationId)) {
        jobs.set(operationId, { generation, status: 'active' });
      }
    },
    cancel(operationId: string): void {
      events.push(`cancel:${operationId}`);
      const job = jobs.get(operationId);
      if (job) job.status = 'cancelled';
    },
    evict(operationId: string): boolean {
      events.push(`evict:${operationId}`);
      const job = jobs.get(operationId);
      if (!job) return false;
      if (job.status === 'active') {
        throw new Error('Cannot evict active adjudication job');
      }
      jobs.delete(operationId);
      return true;
    },
  };
}

test('renewal loss wins during gated load without hanging pass, and stop awaits detached load', async () => {
  for (const mode of ['conflict', 'expired-error'] as const) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const loadBarrier = createBarrier();
    let worker: AdjudicationWorker | undefined;
    let passPromise: Promise<unknown> | undefined;
    let stopPromise: Promise<void> | undefined;
    try {
      const t0 = Date.now();
      const clock = { get now() { return Date.now(); } };
      const store = new FakeStore(clock);
      store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];

      let loadEntered = false;
      let capturedSignal: AbortSignal | undefined;
      const origCreate = store.createProofJob.bind(store);
      store.createProofJob = async (gameId: string, operationId: string, signal?: AbortSignal): Promise<string> => {
        loadEntered = true;
        capturedSignal = signal;
        await loadBarrier.promise;
        return origCreate(gameId, operationId);
      };

      store.renewAdjudication = async () => {
        if (mode === 'conflict') {
          throw new AdjudicationConflictError('claimed by another replica');
        }
        throw new AdjudicationClaimExpiredError('claim expired in DB');
      };

      let steps = 0;
      store.stepProofJob = () => {
        steps += 1;
        return step('ready');
      };

      worker = new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        leaseMs: 10_000,
        proofSliceMs: 50,
        publish: async () => {},
        monotonic: () => Date.now() - t0,
        now: () => Date.now(),
      });

      let passDone = false;
      passPromise = worker.runPass().then((res) => {
        passDone = true;
        return res;
      });
      await pumpUntil(() => loadEntered);
      assert.equal(loadEntered, true, `${mode}: entered createProofJob`);
      assert.equal(capturedSignal?.aborted, false, `${mode}: signal starts active`);

      // Trigger background renewal at half-lease while createProofJob is still gated.
      mock.timers.tick(5_000);
      const finishedWhileGated = await pumpUntil(() => passDone);
      assert.equal(finishedWhileGated, true, `${mode}: renewal loss must win during gated load`);
      assert.equal(capturedSignal?.aborted, true, `${mode}: pending load signal aborted on renewal loss`);

      const pass = await passPromise;
      assert.deepEqual(pass, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });
      assert.equal(steps, 0, `${mode}: proof never stepped after renewal loss`);
      assert.equal(store.settles.length, 0, `${mode}: never settled after renewal loss`);

      // stop() must wait for the detached pending load to settle before resolving.
      let stopResolved = false;
      stopPromise = worker.stop().then(() => {
        stopResolved = true;
      });
      await pumpUntil(() => stopResolved, 5);
      assert.equal(stopResolved, false, `${mode}: stop waits for detached createProofJob load`);

      loadBarrier.resolve();
      await stopPromise;
      assert.equal(stopResolved, true, `${mode}: stop resolves after detached load settles`);
    } finally {
      try {
        loadBarrier.resolve();
        await Promise.allSettled([passPromise, stopPromise]);
        if (worker) await worker.stop();
      } finally {
        mock.timers.reset();
      }
    }
  }
});

test('late completion frees capacity across resolved, ambiguous-rejected, and signal-aborted gated loads', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  const barriers = [createBarrier(), createBarrier(), createBarrier()];
  let worker: AdjudicationWorker | undefined;
  let activePass: Promise<unknown> | undefined;
  try {
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);
    const controller = createBoundedControllerTracker(1);

    const OP1 = '018f2780-0000-7000-8000-000000000101';
    const OP2 = '018f2780-0000-7000-8000-000000000102';
    const OP3 = '018f2780-0000-7000-8000-000000000103';
    const OP4 = '018f2780-0000-7000-8000-000000000104';
    const OP5 = '018f2780-0000-7000-8000-000000000105';
    const OP6 = '018f2780-0000-7000-8000-000000000106';

    store.cancelProofJob = (op = OP): void => {
      store.calls.push('cancel');
      controller.cancel(op);
    };
    store.evictProofJob = (op = OP): boolean => {
      store.calls.push('evict');
      return controller.evict(op);
    };
    store.stepProofJob = (opId: string, budget: number): JobStepResult => {
      assert.equal(controller.jobs.get(opId)?.status, 'active', `step requires active job for ${opId}`);
      return step(budget === 0 ? 'active' : 'ready');
    };

    let gatedOp: string | undefined;
    store.createProofJob = async (_gameId: string, op: string, signal?: AbortSignal): Promise<string> => {
      store.calls.push(`create:${op}`);
      if (op === OP1) {
        gatedOp = op;
        await barriers[0]!.promise;
        // Simulate a store/boundary that already installed before observing abort.
        controller.install(op, 1);
        return op;
      }
      if (op === OP3) {
        gatedOp = op;
        await barriers[1]!.promise;
        // Ambiguous failure: job was installed in controller, then async reply rejected.
        controller.install(op, 1);
        throw new Error('ambiguous failure after controller install');
      }
      if (op === OP5) {
        gatedOp = op;
        await barriers[2]!.promise;
        signal?.throwIfAborted();
        controller.install(op, 1);
        return op;
      }
      controller.install(op, 1);
      return op;
    };

    let renewMode: 'conflict' | 'transient' = 'conflict';
    let renewAttempts = 0;
    const origRenew = store.renewAdjudication.bind(store);
    store.renewAdjudication = async (params) => {
      if (params.grant.operationId === OP1 || params.grant.operationId === OP3 || params.grant.operationId === OP5) {
        renewAttempts += 1;
        if (renewMode === 'conflict') {
          throw new AdjudicationConflictError('lease lost');
        }
        throw new Error('transient renewal outage');
      }
      return origRenew(params);
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      leaseMs: 10_000,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => Date.now() - t0,
      now: () => Date.now(),
    });

    // Scenario A: OP1 loses renewal during gated load, then late resolve installs into capacity-1 controller and is freed.
    store.claimable = [{ gameId: GAME, operationId: OP1, generation: '0' }];
    activePass = worker.runPass();
    await pumpUntil(() => gatedOp === OP1);
    mock.timers.tick(5_000);
    const pass1 = await activePass;
    assert.deepEqual(pass1, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });

    barriers[0]!.resolve();
    const op1Freed = await pumpUntil(() => controller.jobs.size === 0 && controller.events.includes(`evict:${OP1}`));
    assert.equal(op1Freed, true, 'late resolved OP1 must be cancelled and evicted to free controller slot');

    store.claimable = [{ gameId: GAME, operationId: OP2, generation: '0' }];
    const pass2 = await worker.runPass();
    assert.equal(pass2.settled, 1, 'OP2 uses freed capacity-1 controller slot');
    assert.equal(controller.jobs.size, 0);

    // Scenario B: OP3 expires during gated load, then late ambiguous rejection installs and still frees capacity.
    renewMode = 'transient';
    renewAttempts = 0;
    let pass3Done = false;
    store.claimable = [{ gameId: GAME, operationId: OP3, generation: '0' }];
    activePass = worker.runPass().then((res) => {
      pass3Done = true;
      return res;
    });
    await pumpUntil(() => gatedOp === OP3);
    mock.timers.tick(5_000);
    await pumpUntil(() => renewAttempts >= 1);
    for (let i = 0; i < 6 && !pass3Done; i += 1) {
      mock.timers.tick(1_000);
      await yieldToLoop();
    }
    const pass3 = await activePass;
    assert.deepEqual(pass3, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });

    barriers[1]!.resolve();
    const op3Freed = await pumpUntil(() => controller.jobs.size === 0 && controller.events.includes(`evict:${OP3}`));
    assert.equal(op3Freed, true, 'late ambiguous rejection for OP3 must still cancel and evict slot');

    store.claimable = [{ gameId: GAME, operationId: OP4, generation: '0' }];
    const pass4 = await worker.runPass();
    assert.equal(pass4.settled, 1, 'OP4 uses freed slot after OP3 ambiguous failure');
    assert.equal(controller.jobs.size, 0);

    // Scenario C: OP5 signal-aborted load rejects with AbortError cleanly without unhandled rejection or leaked slot.
    renewMode = 'conflict';
    store.claimable = [{ gameId: GAME, operationId: OP5, generation: '0' }];
    activePass = worker.runPass();
    await pumpUntil(() => gatedOp === OP5);
    mock.timers.tick(5_000);
    const pass5 = await activePass;
    assert.deepEqual(pass5, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });

    barriers[2]!.resolve();
    await yieldToLoop();
    await yieldToLoop();
    assert.equal(controller.jobs.size, 0);

    store.claimable = [{ gameId: GAME, operationId: OP6, generation: '0' }];
    const pass6 = await worker.runPass();
    assert.equal(pass6.settled, 1, 'OP6 proceeds cleanly after aborted OP5 load');
    assert.equal(unhandled.length, 0, 'no unhandled rejections from late or aborted loads');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    try {
      for (const b of barriers) b.resolve();
      await Promise.allSettled([activePass]);
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});

test('preserve takeover identity: late load resolution or rejection from superseded generation never evicts newer job', async () => {
  for (const staleOutcome of ['resolve', 'reject'] as const) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const load1Barrier = createBarrier();
    let worker: AdjudicationWorker | undefined;
    let pass1Promise: Promise<unknown> | undefined;
    try {
      let mono = 0;
      const t0 = Date.now();
      const clock = { get now() { return Date.now(); } };
      const store = new FakeStore(clock);
      const controller = createBoundedControllerTracker(1);

      let activeCreateNum = 0;
      let load1Entered = false;
      store.cancelProofJob = (op = OP): void => {
        store.calls.push('cancel');
        controller.cancel(op);
      };
      store.evictProofJob = (op = OP): boolean => {
        store.calls.push('evict');
        return controller.evict(op);
      };
      store.createProofJob = async (_gameId: string, op: string): Promise<string> => {
        activeCreateNum += 1;
        const loadNum = activeCreateNum;
        store.calls.push(`create:${op}:${loadNum}`);
        if (loadNum === 1) {
          load1Entered = true;
          await load1Barrier.promise;
          if (staleOutcome === 'reject') {
            throw new Error('late stale load1 failure');
          }
          controller.install(op, 1);
          return op;
        }
        controller.install(op, 2);
        return op;
      };

      store.renewAdjudication = async (params) => {
        if (params.grant.generation === '1') {
          throw new AdjudicationConflictError('gen 1 lost lease');
        }
        return store.grant(Date.now() + params.extensionMs, params.grant.gameId, params.grant.operationId, String(Number(params.grant.generation) + 1));
      };

      let stepMode: 'pending' | 'ready' = 'pending';
      store.stepProofJob = (opId, budget) => {
        assert.deepEqual(controller.jobs.get(opId), { generation: 2, status: 'active' }, `${staleOutcome}: gen 2 job must remain active`);
        if (budget > 0) mono += 100;
        return step(budget === 0 ? 'active' : stepMode === 'pending' ? 'active' : 'ready');
      };

      worker = new AdjudicationWorker({
        store,
        executorId: EXECUTOR,
        leaseMs: 10_000,
        proofSliceMs: 50,
        publish: async () => {},
        monotonic: () => mono + (Date.now() - t0),
        now: () => Date.now(),
      });

      // Pass 1: gen 1 enters createProofJob and pauses on load1Barrier.
      store.claimable = [{ gameId: GAME, operationId: OP, generation: '0' }];
      pass1Promise = worker.runPass();
      await pumpUntil(() => load1Entered);

      // Renewal loss occurs while load1 is still gated -> pass 1 returns skipped.
      mock.timers.tick(5_000);
      const pass1 = await pass1Promise;
      assert.deepEqual(pass1, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });

      // Pass 2: gen 2 takes over OP while load1 is STILL pending, installs gen 2 job, and stays pending.
      store.claimable = [{ gameId: GAME, operationId: OP, generation: '1' }];
      const pass2 = await worker.runPass();
      assert.equal(pass2.pending, 1, `${staleOutcome}: gen 2 takeover job is held pending`);
      assert.deepEqual(controller.jobs.get(OP), { generation: 2, status: 'active' });

      const eventsBeforeStaleFinish = [...controller.events];

      // Now stale load1 finishes late (either resolving without honoring AbortSignal, or rejecting).
      load1Barrier.resolve();
      await yieldToLoop();
      await yieldToLoop();

      assert.deepEqual(
        controller.events,
        eventsBeforeStaleFinish,
        `${staleOutcome}: stale load1 completion must NOT cancel or evict newer gen 2 job`,
      );
      assert.deepEqual(
        controller.jobs.get(OP),
        { generation: 2, status: 'active' },
        `${staleOutcome}: gen 2 job identity preserved across late stale load1 completion`,
      );

      // Pass 3: gen 2 finishes proof and settles at its own generation.
      stepMode = 'ready';
      const pass3 = await worker.runPass();
      assert.equal(pass3.settled, 1, `${staleOutcome}: takeover gen 2 settled`);
      assert.equal(pass3.pending, 0);
      assert.equal(store.settles.length, 1);
      assert.equal(store.settles[0]!.grant.generation, '2');
      assert.equal(controller.jobs.size, 0, `${staleOutcome}: gen 2 cleaned up after settlement`);
      assert.equal(unhandled.length, 0, `${staleOutcome}: no unhandled rejections`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      try {
        load1Barrier.resolve();
        await Promise.allSettled([pass1Promise]);
        if (worker) await worker.stop();
      } finally {
        mock.timers.reset();
      }
    }
  }
});

test('detached pending loads count against capacity bound and prevent unbounded replacement loads until settled', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const barriers = [createBarrier(), createBarrier()];
  let worker: AdjudicationWorker | undefined;
  let pass1Promise: Promise<unknown> | undefined;
  let pass2Promise: Promise<unknown> | undefined;
  try {
    let monoOffset = 0;
    const t0 = Date.now();
    const clock = { get now() { return Date.now(); } };
    const store = new FakeStore(clock);

    const OP1 = '018f2780-0000-7000-8000-000000000201';
    const OP2 = '018f2780-0000-7000-8000-000000000202';
    const OP3 = '018f2780-0000-7000-8000-000000000203';

    let enteredLoads = 0;
    const origCreate = store.createProofJob.bind(store);
    store.createProofJob = async (gameId: string, operationId: string, signal?: AbortSignal): Promise<string> => {
      if (operationId === OP1 || operationId === OP2) {
        const idx = enteredLoads;
        enteredLoads += 1;
        await barriers[idx]!.promise;
        signal?.throwIfAborted();
      }
      return origCreate(gameId, operationId);
    };

    const origRenew = store.renewAdjudication.bind(store);
    store.renewAdjudication = async (params) => {
      if (params.grant.operationId === OP1 || params.grant.operationId === OP2) {
        throw new AdjudicationConflictError('lost lease during load');
      }
      return origRenew(params);
    };

    let stepMode: 'pending' | 'ready' = 'pending';
    store.stepProofJob = (_opId: string, budget: number): JobStepResult => {
      if (budget > 0 && stepMode === 'pending') {
        monoOffset += 100;
      }
      return step(budget === 0 ? 'active' : stepMode === 'pending' ? 'active' : 'ready');
    };

    worker = new AdjudicationWorker({
      store,
      executorId: EXECUTOR,
      maxHeldProofs: 2,
      leaseMs: 10_000,
      proofSliceMs: 50,
      publish: async () => {},
      monotonic: () => monoOffset + (Date.now() - t0),
      now: () => Date.now(),
    });

    // Pass 1: OP1 enters gated load, loses renewal, and detaches (occupies 1 of 2 capacity slots).
    store.claimable = [{ gameId: GAME, operationId: OP1, generation: '0' }];
    pass1Promise = worker.runPass();
    await pumpUntil(() => enteredLoads === 1);
    mock.timers.tick(5_000);
    const pass1 = await pass1Promise;
    assert.deepEqual(pass1, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: false });

    // Pass 2: OP2 enters gated load (occupying 2nd slot, claimLimit=1 matches full page), loses renewal, and detaches.
    store.claimable = [{ gameId: GAME, operationId: OP2, generation: '0' }];
    pass2Promise = worker.runPass();
    await pumpUntil(() => enteredLoads === 2);
    mock.timers.tick(5_000);
    const pass2 = await pass2Promise;
    assert.deepEqual(pass2, { settled: 0, released: 0, skipped: 1, failed: 0, pending: 0, more: true });

    // Pass 3: While both detached loads remain pending, capacityBound=2 prevents admitting OP3.
    const claimsBeforePass3 = store.claims.length;
    store.claimable = [{ gameId: GAME, operationId: OP3, generation: '0' }];
    const pass3 = await worker.runPass();
    assert.deepEqual(pass3, { settled: 0, released: 0, skipped: 0, failed: 0, pending: 0, more: false });
    assert.equal(store.claims.length, claimsBeforePass3, 'no new claim admitted while detached loads saturate maxHeldProofs');

    // Releasing one detached load frees one capacity slot, allowing OP3 to claim, renew healthily, and settle.
    barriers[0]!.resolve();
    await yieldToLoop();
    await yieldToLoop();

    const pass4 = await worker.runPass();
    assert.deepEqual(pass4, { settled: 0, released: 0, skipped: 0, failed: 0, pending: 1, more: true });
    assert.equal(store.claims.length, claimsBeforePass3 + 1);

    mock.timers.tick(5_000);
    const op3Renewed = await pumpUntil(() => store.renewals.some((r) => r.grant.operationId === OP3));
    assert.equal(op3Renewed, true, 'OP3 renews cleanly after predecessors were cancelled');

    stepMode = 'ready';
    const pass5 = await worker.runPass();
    assert.equal(pass5.settled, 1, 'OP3 settled after healthy renewal');
    assert.equal(pass5.pending, 0);
    assert.equal(store.settles.length, 1);
    assert.equal(store.settles[0]!.operationId, OP3);
    assert.equal(store.settles[0]!.grant.generation, '2');
  } finally {
    try {
      for (const b of barriers) b.resolve();
      await Promise.allSettled([pass1Promise, pass2Promise]);
      if (worker) await worker.stop();
    } finally {
      mock.timers.reset();
    }
  }
});
