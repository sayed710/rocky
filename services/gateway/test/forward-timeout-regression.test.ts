import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { test } from 'node:test';
import { Game } from '@chess-platform/game';
import type { Redis, RedisOptions } from 'ioredis';
import type { LogFields, Logger } from '@chess-platform/api';
import { AdjudicationClaimGrant } from '@chess-platform/persistence/pg';
import {
  ADJUDICATION_ACTOR,
  GameAuthority,
  InMemoryEventLog,
  InMemoryPubSub,
  LocalCommandRouter,
  AuthorityCommitError,
  CommandOutcomeUnknownError,
  AuthorityError,
  gameChannel,
  FLAG_ACTOR,
  NO_SHOW_ACTOR,
  type EventLog,
} from '@chess-platform/realtime-gateway';
import {
  OwnerCommandConsumer,
  RedisCommandRouter,
  TracingCommandRouter,
  routeAdjudicationNotice,
} from '../src/command-forwarder.js';
import { OwnershipRegistry, type OwnershipTicket } from '../src/ownership.js';
import { routedExpiry } from '../src/deadline-expiry.js';
import { AdjudicationWorker, routedAdjudicationChange, type AdjudicationWorkStore } from '../src/adjudication-worker.js';
import { requestKey, SETTLE_REQUEST, ENQUEUE_REQUEST } from '../src/forwarded-request.js';
import { ForwardRedis } from './support/forward-redis.js';

// Only transport and lease discovery are simulated. Both replicas use the production
// router/consumer/authority and share the real in-memory event-log implementation.
function fixture(gameId: string) {
  const store = new InMemoryEventLog();
  const ownerPubSub = new InMemoryPubSub();
  const owner = new GameAuthority(ownerPubSub, () => 1000, store);
  const other = new GameAuthority(new InMemoryPubSub(), () => 1000, store);
  const transport = new ForwardRedis();
  const redis = transport.client;
  let claims = 0;
  const registry = {
    holdsValidLease: () => false,
    claim: async () => { claims += 1; return { owned: false, ownerNodeId: 'owner' }; },
    setHooks: () => undefined,
  } as unknown as OwnershipRegistry;
  const consumer = new OwnerCommandConsumer(owner, redis);
  consumer.bindOwner('owner');
  const router = new RedisCommandRouter({
    authority: other, registry, redis, nodeId: 'forwarder',
    forwardTimeoutMs: 1000, consumer: new OwnerCommandConsumer(other, redis),
  });
  const consume = async (copy?: string) => {
    const payload = copy ?? transport.lists.get(`game:cmd:v2:${gameId}`)?.shift();
    assert.ok(payload, 'forwarded command exists in transport queue');
    // Exercise the actual receiving path without launching an infinite BLPOP loop.
    // @ts-expect-error accessing private method for focused regression test
    await consumer.processCommand(payload);
  };
  return {
    store, owner, ownerPubSub, router, transport, consumer, consume, claims: () => claims,
    onTimeout: (work: () => Promise<void>) => { transport.onWait = work; },
    create: () => owner.createGame({
      gameId, players: { white: 'alice', black: 'bob' }, rated: false,
      timeControl: { initialMs: 300_000, incrementMs: 0, delayMs: 0, kind: 'increment' },
    }),
  };
}

for (const [actor, command] of [[FLAG_ACTOR, { kind: 'expireFlag' }], [NO_SHOW_ACTOR, { kind: 'expireNoShow' }]] as const) {
  for (const scenario of ['cold-ended', 'resident-ended', 'watched-ended', 'cold-active'] as const) {
    test(`R-03: late unowned ${command.kind} cleans only its temporary unwatched ended copy (${scenario})`, async () => {
      const id = `late-unowned-${command.kind}-${scenario}`;
      const f = fixture(id);
      await f.create();
      if (scenario !== 'cold-active') await f.owner.apply(id, 'alice', { kind: 'resign' });
      const before = await f.store.load(id);
      if (scenario !== 'resident-ended') f.owner.evict(id);
      f.consumer.watchLocalSessions(() => scenario === 'watched-ended');
      f.transport.owner = 'new-owner';
      f.onTimeout(f.consume);
      await assert.rejects(f.router.route(id, actor, command), /expired before execution/);
      assert.deepEqual(await f.store.load(id), before, 'unowned delivery cannot append or replay a command');
      assert.equal(f.owner.has(id), scenario !== 'cold-ended', 'retain watched, pre-resident and unfinished copies');
      assert.equal(f.transport.records.values().next().value?.status, 'expired', 'the exact queued request is cancelled safely');
    });
  }
}

test('R-03: resignation rejected by forward timeout must not execute on delayed consumption', async () => {
  const gameId = 'forward-timeout-delayed-resignation';
  const f = fixture(gameId);
  await f.create();
  const before = await f.store.load(gameId);
  let delayed = '';
  f.onTimeout(async () => { delayed = f.transport.lists.get(`game:cmd:v2:${gameId}`)![0]!; });
  await assert.rejects(f.router.route(gameId, 'alice', { kind: 'resign' }), /expired before execution/);
  assert.equal(f.owner.getState(gameId).status.over, false);
  await f.consume(delayed);
  assert.deepEqual(await f.store.load(gameId), before, 'expired command must not append events');
  assert.equal(f.owner.getState(gameId).status.over, false, 'expired resignation must not end game');
});

test('R-03: committed resignation survives a lost acknowledgement and durable replay', async () => {
  const gameId = 'forward-timeout-lost-ack';
  const f = fixture(gameId);
  await f.create();
  f.onTimeout(f.consume);
  const result = await f.router.route(gameId, 'alice', { kind: 'resign' });
  assert.equal(result.state.status.over, true, 'retained result reconciles lost response');
  assert.equal(f.owner.getState(gameId).status.over, true, 'commit precedes response timeout');
  const committed = await f.store.load(gameId);
  assert.equal(committed.filter(({ event }) => event.type === 'GameEnded').length, 1);
  const replay = new GameAuthority(new InMemoryPubSub(), () => 1000, f.store);
  await replay.ensureLoaded(gameId);
  assert.equal(replay.getState(gameId).status.over, true, 'authoritative committed result survives replay');
});

test('R-03: lost persistence acknowledgement preserves commit without claiming an exact confirmation', async () => {
  const id = 'forward-commit-ack-lost'; const f = fixture(id); await f.create();
  const receipts: string[] = [];
  f.ownerPubSub.subscribe(gameChannel(id), (msg) => { if (msg.t === 'commandConfirmed') receipts.push(msg.requestId); });
  const append = f.store.append.bind(f.store);
  f.store.append = async (...args) => { await append(...args); throw new Error('commit acknowledgement lost'); };
  f.onTimeout(f.consume);
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), CommandOutcomeUnknownError);
  assert.equal((await f.store.load(id)).filter(({ event }) => event.type === 'GameEnded').length, 1);
  assert.equal(f.owner.getState(id).status.over, true);
  assert.deepEqual(receipts, [], 'unconfirmed persistence never fabricates a successful receipt');
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * Await a latch while yielding to the real event loop. `setTimeout` is mocked in these tests, so
 * `setImmediate` is the only clock that still advances; bounding the wait keeps a worker that never
 * claims/publishes from hanging the whole file and cancelling the tests that follow.
 */
async function waitForLatch(
  pending: { readonly promise: Promise<void> },
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  let settled = false;
  void pending.promise.then(() => { settled = true; });
  const deadline = Date.now() + timeoutMs;
  while (!settled) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await yieldToLoop();
  }
}

test('R-03: timeout during append is unknown, preserves commit, and never replays on takeover', async () => {
  const id = 'forward-inflight'; const f = fixture(id); await f.create();
  const entered = latch(); const release = latch();
  const append = f.store.append.bind(f.store);
  f.store.append = async (...args) => { entered.resolve(); await release.promise; return append(...args); };
  let processing!: Promise<void>; let copy = '';
  f.onTimeout(async () => {
    copy = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
    processing = f.consume(); await entered.promise;
  });
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), (err: unknown) => {
    assert.ok(err instanceof CommandOutcomeUnknownError); assert.ok(err.requestId.startsWith('forwarder-')); return true;
  });
  assert.equal(f.claims(), 1, 'no timeout takeover or automatic local replay');
  assert.equal(f.owner.getState(id).status.over, false);
  release.resolve(); await processing; await f.consume(copy);
  assert.equal((await f.store.load(id)).filter(({ event }) => event.type === 'GameEnded').length, 1);
});

test('R-03: waiting behind authority lock remains queued and is cancelled at timeout', async () => {
  const id = 'forward-lock-wait'; const f = fixture(id); await f.create();
  const entered = latch(); const release = latch(); const append = f.store.append.bind(f.store);
  f.store.append = async (...args) => { entered.resolve(); await release.promise; return append(...args); };
  const move = f.owner.apply(id, 'alice', { kind: 'move', uci: 'e2e4' });
  await entered.promise;
  let processing!: Promise<void>;
  f.onTimeout(async () => { processing = f.consume(); });
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), /expired before execution/);
  release.resolve(); await move; await processing;
  assert.equal(f.owner.getState(id).ply, 1);
  assert.equal(f.owner.getState(id).status.over, false);
  assert.equal((await f.store.load(id)).filter(({ event }) => event.type === 'GameEnded').length, 0);
});

for (const time of [999, 1000]) {
  test(`R-03: Redis admission boundary at ${time}ms`, async () => {
    const id = `forward-boundary-${time}`; const f = fixture(id); await f.create();
    f.onTimeout(async () => { f.transport.now = time; await f.consume(); });
    if (time < 1000) assert.equal((await f.router.route(id, 'alice', { kind: 'resign' })).state.status.over, true);
    else await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), /expired before execution/);
    assert.equal(f.owner.getState(id).status.over, time < 1000);
  });
}

test('R-03: Redis completion failure after commit returns unknown and duplicates cannot mutate', async () => {
  const id = 'forward-finish-failure'; const f = fixture(id); await f.create();
  f.transport.failFinish = true; let copy = '';
  f.onTimeout(async () => {
    copy = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
    await assert.rejects(f.consume(), /Redis unavailable after commit/);
  });
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), CommandOutcomeUnknownError);
  const committed = await f.store.load(id);
  f.transport.failFinish = false;
  await f.consume(copy);
  f.transport.now = 31_001; await f.consume(copy); // Tombstone TTL elapsed: missing never authorizes execution.
  assert.deepEqual(await f.store.load(id), committed);
});

test('R-03: response transport failure does not overwrite retained successful result', async () => {
  const id = 'forward-response-failure'; const f = fixture(id); await f.create();
  f.transport.failResponse = true;
  f.onTimeout(async () => { await assert.rejects(f.consume(), /response lost/); });
  assert.equal((await f.router.route(id, 'alice', { kind: 'resign' })).state.status.over, true);
});

test('R-03: response connection timeout settles queued work without late execution', async () => {
  const id = 'forward-response-timeout'; const f = fixture(id); await f.create();
  f.transport.responseConnectionLost = true;
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), /expired before execution/);
  assert.equal(f.owner.getState(id).status.over, false);
  assert.equal(f.transport.lists.get(`game:cmd:v2:${id}`)?.length, 0);
});

test('R-03: response connection timeout recovers a retained durable result', async () => {
  const id = 'forward-response-timeout-committed'; const f = fixture(id); await f.create();
  f.transport.responseConnectionLost = true; f.onTimeout(f.consume);
  assert.equal((await f.router.route(id, 'alice', { kind: 'resign' })).state.status.over, true);
  assert.equal((await f.store.load(id)).filter(({ event }) => event.type === 'GameEnded').length, 1);
});

test('R-03: uncertain enqueue response cancels queued work without applying it', async () => {
  const id = 'forward-enqueue-lost'; const f = fixture(id); await f.create();
  f.transport.enqueueReplyLost = true;
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), /expired before execution/);
  assert.equal(f.owner.getState(id).status.over, false);
  assert.equal(f.transport.lists.get(`game:cmd:v2:${id}`)?.length, 0);
});

test('R-03: a failed pre-dispatch connection is a confirmed failure, not an unknown execution', async () => {
  const id = 'forward-connect-refused'; const f = fixture(id); await f.create();
  f.transport.connectionRefused = true;
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), (err: unknown) => {
    assert.ok(err instanceof AuthorityError); assert.equal(err.code, 'invalid_command');
    assert.match(err.message, /not dispatched/); return true;
  });
  assert.equal(f.transport.enqueueAttempts, 0);
  assert.equal(f.transport.records.size, 0);
  assert.equal(f.owner.getState(id).status.over, false);
});

test('R-03: an uncertain live queued move can execute on a later turn before its original deadline', async () => {
  const id = 'forward-live-later-turn'; const f = fixture(id); await f.create();
  f.transport.enqueueReplyLost = true; f.transport.failSettle = true;
  const receipts: string[] = [];
  f.ownerPubSub.subscribe(gameChannel(id), (msg) => { if (msg.t === 'commandConfirmed') receipts.push(msg.requestId); });
  await assert.rejects(f.router.route(id, 'alice', { kind: 'move', uci: 'g1f3' }), CommandOutcomeUnknownError);
  const payload = f.transport.lists.get(`game:cmd:v2:${id}`)!.shift()!;
  await f.owner.apply(id, 'alice', { kind: 'move', uci: 'd2d4' });
  await f.owner.apply(id, 'bob', { kind: 'move', uci: 'd7d5' });
  assert.equal(f.owner.getState(id).ply, 2, 'other requests do not cancel this live identity');
  f.transport.now = 999; await f.consume(payload);
  assert.equal(f.owner.getState(id).ply, 3);
  assert.equal((await f.store.load(id)).filter(({ event }) => event.type === 'MovePlayed').length, 3);
  assert.equal(f.transport.enqueueAttempts, 1, 'this is first execution, never automatic replay');
  assert.deepEqual(receipts, [JSON.parse(payload).requestId], 'durable success confirms the exact original identity');
});

test('R-03: lost enqueue acknowledgement cannot recreate its identity after reconnect beyond retention', async () => {
  const id = 'forward-enqueue-reconnect'; const f = fixture(id); await f.create();
  f.transport.enqueueReplyLost = true; f.transport.reconnectAfterLostEnqueue = true;
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), CommandOutcomeUnknownError);
  assert.equal(f.transport.enqueueAttempts, 1, 'unfulfilled enqueue is never automatically resent');
  const copy = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
  await f.consume(copy);
  assert.equal(f.owner.getState(id).status.over, false);
  assert.equal((await f.store.load(id)).filter(({ event }) => event.type === 'GameEnded').length, 0);
});

test('R-03: legacy envelopes fail closed without appending events', async () => {
  const id = 'forward-legacy'; const f = fixture(id); await f.create();
  const before = await f.store.load(id);
  await f.consume(JSON.stringify({ requestId: 'legacy', gameId: id, userId: 'alice', cmd: { kind: 'resign' }, responseKey: 'game:resp:legacy' }));
  assert.deepEqual(await f.store.load(id), before);
});

test('R-03: valid move retains identity and duplicate delivery leaves event log unchanged', async () => {
  const id = 'forward-valid-move'; const f = fixture(id); await f.create(); let copy = '';
  f.transport.loseResponses = false;
  f.onTimeout(async () => { copy = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!; await f.consume(); });
  assert.equal((await f.router.route(id, 'alice', { kind: 'move', uci: 'e2e4' })).state.ply, 1);
  const committed = await f.store.load(id); await f.consume(copy);
  assert.deepEqual(await f.store.load(id), committed);
});

test('R-03: Redis failure during timeout produces unknown, never a confirmed rejection', async () => {
  const id = 'forward-settle-failure'; const f = fixture(id); await f.create();
  f.transport.failSettle = true;
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), CommandOutcomeUnknownError);
  const queued = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
  f.transport.now = 1000; await f.consume(queued);
  assert.equal(f.owner.getState(id).status.over, false, 'server deadline still protects queued work when cancellation cannot reach Redis');
});

test('R-03: failure before admission revokes the queued identity before reporting expiration', async () => {
  const id = 'forward-load-failure'; const f = fixture(id); await f.create();
  f.owner.evict(id); const load = f.store.load.bind(f.store); let copy = '';
  f.store.load = async () => [];
  f.onTimeout(async () => { copy = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!; await f.consume(); });
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), /expired before execution/);
  f.store.load = load; await f.consume(copy);
  assert.equal((await f.store.load(id)).filter(({ event }) => event.type === 'GameEnded').length, 0);
});

test('c689d215: adjudicationChanged rejects pre-dispatch abort before enqueue, while normal expiry stays uncancelled mid-route', async () => {
  // Part A: abort while ownership claim is pending cancels before Redis enqueue.
  const id = 'notice-abort-pre-dispatch';
  const f = fixture(id);
  await f.create();
  const claimEntered = latch();
  const claimRelease = latch();
  const registry = {
    holdsValidLease: () => false,
    claim: async () => {
      claimEntered.resolve();
      await claimRelease.promise;
      return { owned: false, ownerNodeId: 'owner' };
    },
    setHooks: () => undefined,
  } as unknown as OwnershipRegistry;
  const router = new RedisCommandRouter({
    authority: f.owner,
    registry,
    redis: f.transport.client,
    nodeId: 'forwarder',
    forwardTimeoutMs: 1_000,
    consumer: new OwnerCommandConsumer(f.owner, f.transport.client),
  });
  const notify = routedAdjudicationChange({
    authority: f.owner,
    router,
    hasLocalSessions: () => false,
  });
  const controller = new AbortController();
  const pending = notify(
    {
      kind: 'settled',
      gameId: id,
      receipt: {
        gameId: id,
        operationId: randomUUID(),
        startedSeq: 1,
        finalSeq: 1,
        eventCount: 1,
        completedAt: 1_000,
        resolvedEvent: {
          type: 'AdjudicationResolved',
          gameId: id,
          operationId: randomUUID(),
          startedSeq: 1,
          at: 1_000,
          rulesVersion: 'rocky-adjudication@1',
          effects: [],
        },
      },
    },
    controller.signal,
  );
  await claimEntered.promise;
  controller.abort();
  claimRelease.resolve();
  await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.equal(f.transport.enqueueAttempts, 0);
  assert.equal(f.transport.records.size, 0);

  // Part B: normal flag expiry never threads AbortSignal into RedisCommandRouter mid-route.
  const flagId = 'normal-expiry-not-aborted-mid-route';
  const fFlag = fixture(flagId);
  await fFlag.create();
  const expireFlag = routedExpiry(
    { authority: fFlag.owner, router: fFlag.router, hasLocalSessions: () => false },
    FLAG_ACTOR,
    { kind: 'expireFlag' },
  );
  const flagController = new AbortController();
  fFlag.onTimeout(async () => {
    flagController.abort();
    await fFlag.consume();
  });
  await assert.rejects(expireFlag(flagId, flagController.signal), /Flag expiry refused: not due/);
  assert.equal(fFlag.transport.enqueueAttempts, 1, 'normal expiry ran through remote owner without aborting blpop');
});

test('c689d215: adjudicationChanged rejects before local authority admission without interrupting started DB work', async () => {
  const id = 'notice-local-admission-and-db';
  const baseLog = new InMemoryEventLog();
  let holdLoadSince = false;
  const loadEntered = latch();
  const loadRelease = latch();
  let absorbReads = 0;
  const store: EventLog = {
    append: (g, expectedSeq, events, signal) => baseLog.append(g, expectedSeq, events, signal),
    load: (g, signal) => baseLog.load(g, signal),
    exists: (g, signal) => baseLog.exists(g, signal),
    head: (g, signal) => baseLog.head(g, signal),
    heads: (ids, signal) => baseLog.heads(ids, signal),
    loadSince: async (g, afterSeq, signal) => {
      absorbReads += 1;
      if (holdLoadSince) {
        loadEntered.resolve();
        await loadRelease.promise;
      }
      return baseLog.loadSince(g, afterSeq, signal);
    },
  };
  const authority = new GameAuthority(new InMemoryPubSub(), () => 1_000, store);
  await authority.createGame({
    gameId: id,
    players: { white: 'alice', black: 'bob' },
    rated: false,
    timeControl: { initialMs: 300_000, incrementMs: 0, delayMs: 0, kind: 'increment' },
  });

  const ticket: OwnershipTicket = { gameId: id, nodeId: 'owner', claimGeneration: 1 };
  let gateValidateTicket = true;
  const ticketEntered = latch();
  const ticketRelease = latch();
  let releases = 0;
  const registry = {
    holdsValidLease: () => true,
    captureTicket: () => ticket,
    isTicketCurrent: () => true,
    validateTicket: async () => {
      if (gateValidateTicket) {
        ticketEntered.resolve();
        await ticketRelease.promise;
      }
      return true;
    },
    release: async () => { releases += 1; },
    setHooks: () => undefined,
  } as unknown as OwnershipRegistry;
  const transport = new ForwardRedis();
  const router = new RedisCommandRouter({
    authority,
    registry,
    redis: transport.client,
    nodeId: 'owner',
    forwardTimeoutMs: 1_000,
    consumer: new OwnerCommandConsumer(authority, transport.client),
  });
  const notify = routedExpiry(
    { authority, router, hasLocalSessions: () => true },
    ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' },
  );

  // Part A: abort during beforeExecute rejects before local authority absorbDurable DB read begins.
  const preAdmissionController = new AbortController();
  const preAdmission = notify(id, preAdmissionController.signal);
  await ticketEntered.promise;
  preAdmissionController.abort();
  ticketRelease.resolve();
  await assert.rejects(preAdmission, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.equal(absorbReads, 0, 'abort before admission must not start durable log read');
  assert.equal(releases, 0);

  // Part B: once absorbDurable DB read has started, aborting must not interrupt it.
  const seeded = Game.fromEvents((await baseLog.load(id)).map((entry) => entry.event));
  const moved = seeded.playMove('e2e4', 1_100);
  await baseLog.append(id, 0, moved.events);
  gateValidateTicket = false;
  holdLoadSince = true;

  const dbController = new AbortController();
  const inFlightDb = notify(id, dbController.signal);
  await loadEntered.promise;
  dbController.abort();
  loadRelease.resolve();
  await inFlightDb;
  assert.equal(absorbReads, 1);
  assert.equal(authority.getState(id).ply, 1, 'already-started durable DB fold completed despite abort');
});

test('c689d215: queued remote adjudicationChanged preserves requestId and confirms expiry via settleForward', async () => {
  const id = 'notice-abort-queued-remote';
  const f = fixture(id);
  await f.create();
  const notify = routedExpiry(
    { authority: f.owner, router: f.router, hasLocalSessions: () => false },
    ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' },
  );
  const controller = new AbortController();
  let queuedPayload = '';
  let requestId = '';
  f.onTimeout(async () => {
    queuedPayload = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
    requestId = JSON.parse(queuedPayload).requestId as string;
    controller.abort();
  });

  await assert.rejects(notify(id, controller.signal), (err: unknown) => {
    assert.ok(err instanceof AuthorityError);
    assert.equal(err.code, 'command_expired');
    return true;
  });
  assert.equal(f.transport.enqueueAttempts, 1, 'never reapplies under a second identity');
  assert.equal(f.transport.records.get(requestKey(requestId))?.status, 'expired');
  assert.equal(f.transport.lists.get(`game:cmd:v2:${id}`)?.length, 0);

  await f.consume(queuedPayload);
  assert.equal(f.owner.getState(id).ply, 0);
});

test('c689d215: started remote adjudicationChanged preserves CommandOutcomeUnknownError(requestId) and completes owner DB work', async () => {
  const id = 'notice-abort-started-remote';
  const f = fixture(id);
  await f.create();
  const seeded = Game.fromEvents((await f.store.load(id)).map((entry) => entry.event));
  const moved = seeded.playMove('e2e4', 1_100);
  await f.store.append(id, 0, moved.events);

  const dbEntered = latch();
  const dbRelease = latch();
  const origLoadSince = f.store.loadSince.bind(f.store);
  f.store.loadSince = async (gameId, afterSeq, signal) => {
    dbEntered.resolve();
    await dbRelease.promise;
    return origLoadSince(gameId, afterSeq, signal);
  };

  const notify = routedExpiry(
    { authority: f.owner, router: f.router, hasLocalSessions: () => false },
    ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' },
  );
  const controller = new AbortController();
  let requestId = '';
  let processing!: Promise<void>;
  f.onTimeout(async () => {
    const payload = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
    requestId = JSON.parse(payload).requestId as string;
    processing = f.consume();
    await dbEntered.promise;
    controller.abort();
  });

  await assert.rejects(notify(id, controller.signal), (err: unknown) => {
    assert.ok(err instanceof CommandOutcomeUnknownError);
    assert.equal(err.requestId, requestId);
    return true;
  });
  assert.equal(f.transport.enqueueAttempts, 1, 'preserves original identity without reapplying');
  assert.equal(f.transport.records.get(requestKey(requestId))?.status, 'started');

  dbRelease.resolve();
  await processing;
  assert.equal(f.owner.getState(id).ply, 1, 'already-started owner DB fold completed safely');
});

test('c689d215: AdjudicationWorker stop/drain records uncertainty with requestId and retains safe recovery', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let worker: AdjudicationWorker | undefined;
  let dbRelease = latch();
  let dbEntered = latch();
  // Fake monotonic clock: publication backoff is measured against it, so advance it deliberately.
  let mono = 0;
  try {
    const id = randomUUID();
    const opId = randomUUID();
    const executorId = randomUUID();
    const f = fixture(id);
    await f.create();

    let holdDb = true;
    const origLoadSince = f.store.loadSince.bind(f.store);
    f.store.loadSince = async (gameId, afterSeq, signal) => {
      if (holdDb) {
        dbEntered.resolve();
        await dbRelease.promise;
      }
      return origLoadSince(gameId, afterSeq, signal);
    };

    let claimable = true;
    let settled = false;
    let released = false;
    const store: AdjudicationWorkStore = {
      listClaimableAdjudications: async () => (claimable ? [{ gameId: id, operationId: opId, generation: '0' }] : []),
      listReleasableStops: async (_limit, _minAgeMs, excludeGameIds) =>
        settled && !released && !excludeGameIds.includes(id) ? [{ gameId: id, stopOperationId: opId }] : [],
      claimAdjudication: async (params) => {
        claimable = false;
        return new AdjudicationClaimGrant({
          gameId: params.gameId,
          operationId: params.operationId,
          claimId: randomUUID(),
          executorId: params.executorId,
          generation: params.expectedGeneration,
          leaseUntil: new Date(10_000),
          leaseRemainingMs: 10_000,
          capability: Buffer.alloc(32, 1),
        });
      },
      renewAdjudication: async () => {
        throw new Error('not expected');
      },
      createProofJob: async (_g, op) => op,
      stepProofJob: (operationId) => ({
        operationId,
        status: 'ready',
        workCompleted: 1,
        deltaWork: 1,
        slicesExecuted: 1,
        handlesReady: true,
      }),
      escalateProofJob: () => false,
      concludeUnresolvedProofJob: (operationId) => ({
        operationId,
        status: 'ready',
        workCompleted: 0,
        deltaWork: 0,
        slicesExecuted: 0,
        handlesReady: true,
      }),
      retainedResolutionAt: () => undefined,
      settleAdjudication: async (params) => {
        settled = true;
        return {
          gameId: params.gameId,
          operationId: params.operationId,
          startedSeq: 1,
          finalSeq: 1,
          eventCount: 1,
          completedAt: 1_000,
          resolvedEvent: {
            type: 'AdjudicationResolved',
            gameId: params.gameId,
            operationId: params.operationId,
            startedSeq: 1,
            at: 1_000,
            rulesVersion: 'rocky-adjudication@1',
            effects: [],
          },
        };
      },
      cancelProofJob: () => {},
      evictProofJob: () => true,
      releaseClocks: async (params) => {
        released = true;
        return {
          gameId: params.gameId,
          releaseRequestId: params.releaseRequestId,
          stopOperationId: params.expectedStopOperationId ?? opId,
          releaseSeq: 2,
          at: params.at,
          flagDueMs: null,
          pregameDueMs: null,
        };
      },
    };

    let failures = 0;
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (msg, fields) => {
        errorLogs.push({ msg, fields });
      },
      child: () => logger,
    };

    let lastRequestId = '';
    let processing!: Promise<void>;
    const waitStarted = latch();
    f.onTimeout(async () => {
      const payload = f.transport.lists.get(`game:cmd:v2:${id}`)?.at(-1);
      if (payload) {
        lastRequestId = JSON.parse(payload).requestId as string;
        processing = f.consume();
        await dbEntered.promise;
        waitStarted.resolve();
      }
    });

    worker = new AdjudicationWorker({
      store,
      executorId,
      publishWaitMs: 25,
      leaseMs: 10_000,
      pollMs: 100,
      releaseGraceMs: 0,
      now: () => 1_000,
      monotonic: () => mono,
      publish: routedAdjudicationChange({
        authority: f.owner,
        router: f.router,
        hasLocalSessions: () => false,
      }),
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger,
    });

    // Scenario A: stop() while notice is started remotely aborts wait, records CommandOutcomeUnknownError(requestId),
    // and preserves unpublished notice until recovery completes.
    const pass1 = worker.runPass();
    await waitForLatch(waitStarted, 'the worker to start forwarding the settled notice');
    await worker.stop();
    await pass1;
    assert.equal(failures, 1);
    assert.equal(worker.unpublishedCount, 1);
    assert.equal(released, false, 'clock release blocked while notice outcome is uncertain');
    assert.equal(
      errorLogs.some((e) => e.fields?.['requestId'] === lastRequestId),
      true,
      'uncertainty log records exact forwarded requestId',
    );

    dbRelease.resolve();
    await processing;

    // Restart recovers cleanly: delivers settled notice and releases clock.
    const pumpUntil = async (predicate: () => boolean, maxFlushes = 30): Promise<boolean> => {
      for (let i = 0; i < maxFlushes; i++) {
        if (predicate()) return true;
        await yieldToLoop();
      }
      return predicate();
    };
    holdDb = false;
    // The retained notice may carry a backoff deadline from the failed attempt; make it due on restart.
    mono += 1_000;
    f.onTimeout(async () => { await f.consume(); });
    worker.start();
    t.mock.timers.tick(0);
    assert.equal(await pumpUntil(() => released && worker!.unpublishedCount === 0), true);
    assert.equal(worker.unpublishedCount, 0);
    assert.equal(released, true);
    await worker.stop();

    // Scenario B: publishWaitMs timeout records post-timeout CommandOutcomeUnknownError(requestId) with no unhandled rejection.
    claimable = true;
    settled = false;
    released = false;
    holdDb = true;
    failures = 0;
    errorLogs.length = 0;
    dbEntered = latch();
    dbRelease = latch();
    const waitStartedB = latch();
    f.onTimeout(async () => {
      const payload = f.transport.lists.get(`game:cmd:v2:${id}`)?.at(-1);
      if (payload) {
        lastRequestId = JSON.parse(payload).requestId as string;
        processing = f.consume();
        await dbEntered.promise;
        waitStartedB.resolve();
      }
    });

    const worker2 = new AdjudicationWorker({
      store,
      executorId,
      publishWaitMs: 25,
      leaseMs: 10_000,
      pollMs: 100,
      releaseGraceMs: 0,
      now: () => 1_000,
      monotonic: () => mono,
      publish: routedAdjudicationChange({
        authority: f.owner,
        router: f.router,
        hasLocalSessions: () => false,
      }),
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger,
    });
    try {
      const pass2 = worker2.runPass();
      await waitForLatch(waitStartedB, 'the worker to start forwarding the post-timeout notice');
      t.mock.timers.tick(25);
      await pass2;
      assert.equal(await pumpUntil(() => failures === 1), true, 'post-timeout CommandOutcomeUnknownError increments failuresCounter');
      assert.equal(worker2.unpublishedCount, 1);
      assert.equal(
        errorLogs.some((e) => e.fields?.['requestId'] === lastRequestId),
        true,
        'post-timeout uncertainty log records exact forwarded requestId',
      );
      dbRelease.resolve();
      await processing;
    } finally {
      dbRelease.resolve();
      await worker2.stop();
    }
  } finally {
    dbRelease.resolve();
    if (worker) await worker.stop();
    t.mock.timers.reset();
  }
});

test('D3/R-03: lifecycle refusal before START_REQUEST tombstones the exact identity before replying', async () => {
  const id = 'forward-lifecycle-refusal', f = fixture(id); await f.create(); let copy = '';
  let entered!: () => void, release!: () => void;
  const captured = new Promise<void>(r => { entered = r; });
  const resume = new Promise<void>(r => { release = r; });
  f.consumer.setOwnershipAdmission(async gameId => {
    const lifecycleGeneration = f.owner.captureLifecycle(gameId);
    entered(); await resume;
    return { lifecycleGeneration, ownership: undefined, check: () => undefined };
  });
  f.transport.loseResponses = false;
  f.onTimeout(async () => {
    copy = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
    const delivery = f.consume(); await captured;
    f.owner.evict(id); release(); await delivery;
  });
  await assert.rejects(f.router.route(id, 'alice', { kind: 'resign' }), /expired before execution/);
  assert.equal(f.transport.records.get(requestKey(JSON.parse(copy).requestId))?.status, 'expired');
  await f.consume(copy);
  assert.equal(f.owner.getState(id).status.over, false);
  assert.equal((await f.store.load(id)).filter(e => e.event.type === 'GameEnded').length, 0);
});

test('R-03: stale consumer hands unstarted work to new owner with the same identity', async () => {
  const id = 'forward-owner-handoff'; const f = fixture(id); await f.create(); let copy = '';
  f.transport.owner = 'new-owner';
  f.onTimeout(async () => {
    copy = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
    await f.consume();
    assert.equal(f.owner.getState(id).status.over, false, 'old owner cannot execute');
    assert.equal(f.transport.lists.get(`game:cmd:v2:${id}`)![0], copy, 'same identity and deadline requeued');
    // A separate consumer represents the succeeding replica.
    const successor = new OwnerCommandConsumer(f.owner, f.transport.client); successor.bindOwner('new-owner');
    const payload = f.transport.lists.get(`game:cmd:v2:${id}`)!.shift()!;
    // @ts-expect-error controlled delivery at ownership boundary
    await successor.processCommand(payload);
  });
  assert.equal((await f.router.route(id, 'alice', { kind: 'resign' })).state.status.over, true);
  const committed = await f.store.load(id); await f.consume(copy);
  assert.deepEqual(await f.store.load(id), committed);
});

type RequestClient = {
  on: (event: string, cb: () => void) => void;
  connect: () => Promise<void>;
  blpop: (key: string) => Promise<[string, string] | null>;
  eval: (script: string, n: number, ...input: (string | number)[]) => Promise<string | number>;
  disconnect: () => void;
};

function wrapRequestClients(
  transport: ForwardRedis,
  customize: (index: number, base: RequestClient, options?: Record<string, unknown>) => RequestClient,
): void {
  const origDuplicate = transport.duplicate.bind(transport);
  let duplicateCount = 0;
  (transport as unknown as {
    duplicate: (options?: Record<string, unknown>) => RequestClient;
  }).duplicate = (options?: Record<string, unknown>) => {
    duplicateCount += 1;
    const base = origDuplicate(options) as RequestClient;
    return customize(duplicateCount, base, options);
  };
}

test('rocky-153: notice settle caps monotonic budget at 100ms, honors abort-during-settle reconciliation, and leaves ordinary forwards unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    // Part A: stalled notice settle caps connect + eval to 100ms even when forwardTimeoutMs is 1000ms.
    {
      const id = 'notice-stalled-settle-budget';
      const f = fixture(id);
      await f.create();

      let duplicateCount = 0;
      let settleConnectOptions: { connectTimeout?: number; commandTimeout?: number } | undefined;
      const settleConnectEntered = latch();
      const settleConnectRelease = latch();
      const settleEvalEntered = latch();
      let settleDisconnects = 0;
      let disposed = false;
      let rejectStalledConnect: ((err: Error) => void) | undefined;
      let rejectStalledEval: ((err: Error) => void) | undefined;

      try {
        wrapRequestClients(f.transport, (index, base, options) => {
          duplicateCount = index;
          if (index === 1) return base;
          settleConnectOptions = {
            connectTimeout: typeof options?.['connectTimeout'] === 'number' ? options['connectTimeout'] : undefined,
            commandTimeout: typeof options?.['commandTimeout'] === 'number' ? options['commandTimeout'] : undefined,
          };
          return {
            ...base,
            connect: () => {
              settleConnectEntered.resolve();
              if (disposed) return Promise.reject(new Error('Connection is closed.'));
              return new Promise<void>((resolve, reject) => {
                rejectStalledConnect = reject;
                void settleConnectRelease.promise.then(resolve);
              });
            },
            eval: (script: string, n: number, ...input: (string | number)[]) => {
              if (script === SETTLE_REQUEST) {
                settleEvalEntered.resolve();
                if (disposed) return Promise.reject(new Error('Connection is closed.'));
                return new Promise<string | number>((_resolve, reject) => {
                  rejectStalledEval = reject;
                });
              }
              return base.eval(script, n, ...input);
            },
            disconnect: () => {
              settleDisconnects += 1;
              rejectStalledConnect?.(new Error('Connection is closed.'));
              rejectStalledEval?.(new Error('Connection is closed.'));
              throw new Error('cleanup disconnect failure');
            },
          };
        });

        const notify = routedExpiry(
          { authority: f.owner, router: f.router, hasLocalSessions: () => false },
          ADJUDICATION_ACTOR,
          { kind: 'adjudicationChanged' },
        );
        const controller = new AbortController();
        let requestId = '';
        const blpopEntered = latch();
        f.onTimeout(async () => {
          const payload = f.transport.lists.get(`game:cmd:v2:${id}`)![0]!;
          requestId = JSON.parse(payload).requestId as string;
          blpopEntered.resolve();
          controller.abort();
        });

        let settled = false;
        const pending = notify(id, controller.signal);
        // Observe the planned route rejection immediately so bounded event-loop turns
        // after the 100ms tick do not raise an unhandledRejection before assert.rejects.
        void pending.then(
          () => { settled = true; },
          () => { settled = true; },
        );

        await waitForLatch(blpopEntered, 'blpop to wait before late abort');
        await waitForLatch(settleConnectEntered, 'dedicated settle connection to start connecting');
        assert.deepEqual(settleConnectOptions, { connectTimeout: 100, commandTimeout: 100 });

        // Consume 60ms of the single 100ms monotonic notice settle budget during connect().
        t.mock.timers.tick(60);
        settleConnectRelease.resolve();

        await waitForLatch(settleEvalEntered, 'SETTLE_REQUEST eval to start on dedicated connection');
        t.mock.timers.tick(39);
        await yieldToLoop();
        assert.equal(settled, false, 'single 100ms budget has 1ms remaining at 99ms total');

        // Expiring the final 1ms (100ms total across connect + eval) disconnects and fails unknown.
        t.mock.timers.tick(1);
        for (let turn = 0; turn < 30 && !settled; turn += 1) {
          await yieldToLoop();
        }
        assert.equal(settled, true, 'route must settle within bounded turns once 100ms notice budget expires');
        await assert.rejects(pending, (err: unknown) => {
          assert.ok(err instanceof CommandOutcomeUnknownError);
          assert.equal(err.code, 'outcome_unknown');
          assert.equal(err.requestId, requestId);
          return true;
        });
        await yieldToLoop();
        assert.equal(duplicateCount, 2);
        assert.ok(settleDisconnects >= 1, 'dedicated settle connection disconnected on expiration');
      } finally {
        disposed = true;
        settleConnectRelease.resolve();
        rejectStalledConnect?.(new Error('test cleanup: stalled connect aborted'));
        rejectStalledEval?.(new Error('test cleanup: stalled eval aborted'));
        await yieldToLoop();
      }
    }

    // Part B: abort arriving during notice SETTLE still reconciles within the 100ms cap.
    {
      const id = 'notice-abort-during-settle';
      const f = fixture(id);
      await f.create();

      const settleEntered = latch();
      const settleRelease = latch();
      wrapRequestClients(f.transport, (index, base) => {
        if (index === 1) return base;
        return {
          ...base,
          eval: async (script: string, n: number, ...input: (string | number)[]) => {
            if (script === SETTLE_REQUEST) {
              settleEntered.resolve();
              await settleRelease.promise;
            }
            return base.eval(script, n, ...input);
          },
        };
      });

      const notify = routedExpiry(
        { authority: f.owner, router: f.router, hasLocalSessions: () => false },
        ADJUDICATION_ACTOR,
        { kind: 'adjudicationChanged' },
      );
      const controller = new AbortController();
      const pending = notify(id, controller.signal);

      await waitForLatch(settleEntered, 'notice SETTLE_REQUEST to start after blpop timeout');
      controller.abort();
      await yieldToLoop();
      settleRelease.resolve();

      await assert.rejects(pending, (err: unknown) => {
        assert.ok(err instanceof AuthorityError);
        assert.equal(err.code, 'command_expired');
        return true;
      });
      assert.equal(f.transport.lists.get(`game:cmd:v2:${id}`)?.length, 0);
      assert.equal(f.transport.records.values().next().value?.status, 'expired');
    }

    // Part C: ordinary non-notice forwards preserve rounded timeout semantics without 100ms cap.
    {
      const id = 'ordinary-forward-settle-timeout-unchanged';
      const f = fixture(id);
      await f.create();
      const ordinaryRouter = new RedisCommandRouter({
        authority: f.owner,
        registry: {
          holdsValidLease: () => false,
          claim: async () => ({ owned: false, ownerNodeId: 'owner' }),
          setHooks: () => undefined,
        } as unknown as OwnershipRegistry,
        redis: f.transport.client,
        nodeId: 'forwarder',
        forwardTimeoutMs: 1200,
        consumer: new OwnerCommandConsumer(f.owner, f.transport.client),
      });

      let ordinarySettleOptions: { connectTimeout?: number; commandTimeout?: number } | undefined;
      wrapRequestClients(f.transport, (index, base, options) => {
        if (index === 2) {
          ordinarySettleOptions = {
            connectTimeout: typeof options?.['connectTimeout'] === 'number' ? options['connectTimeout'] : undefined,
            commandTimeout: typeof options?.['commandTimeout'] === 'number' ? options['commandTimeout'] : undefined,
          };
        }
        return base;
      });

      await assert.rejects(ordinaryRouter.route(id, 'alice', { kind: 'resign' }), /expired before execution/);
      assert.deepEqual(ordinarySettleOptions, { connectTimeout: 2_000, commandTimeout: 2_000 });
    }

    assert.deepEqual(unhandled, [], 'stalled eval rejection after expiration must be observed');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    t.mock.timers.reset();
  }
});

test('rocky-153: immediate synchronous abort race observes started rejections, avoids pre-admission enqueue, and ignores cleanup errors', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    // Part A: immediate synchronous abort during connect() avoids enqueueing.
    {
      const id = 'notice-immediate-abort-connect';
      const f = fixture(id);
      await f.create();
      const controller = new AbortController();
      let disconnects = 0;

      wrapRequestClients(f.transport, (_index, base) => ({
        ...base,
        connect: () => {
          controller.abort();
          return Promise.reject(new Error('connect rejected after synchronous abort'));
        },
        disconnect: () => {
          disconnects += 1;
          throw new Error('connect cleanup failed');
        },
      }));

      const notify = routedExpiry(
        { authority: f.owner, router: f.router, hasLocalSessions: () => false },
        ADJUDICATION_ACTOR,
        { kind: 'adjudicationChanged' },
      );
      await assert.rejects(notify(id, controller.signal), (err: unknown) => err instanceof Error && err.name === 'AbortError');
      await yieldToLoop();
      assert.ok(disconnects >= 1);
      assert.equal(f.transport.enqueueAttempts, 0);
      assert.equal(f.transport.records.size, 0);
    }

    // Part B: immediate synchronous abort during enqueue eval() settles missing state as outcome_unknown(requestId).
    {
      const id = 'notice-immediate-abort-enqueue';
      const f = fixture(id);
      await f.create();
      const controller = new AbortController();
      let duplicateCount = 0;
      let enqueueDisconnects = 0;
      let settleDisconnects = 0;
      let dispatchedRequestId = '';

      wrapRequestClients(f.transport, (index, base) => {
        duplicateCount = index;
        if (index === 1) {
          return {
            ...base,
            eval: (script: string, n: number, ...input: (string | number)[]) => {
              if (script === ENQUEUE_REQUEST) {
                dispatchedRequestId = JSON.parse(String(input[n])).requestId as string;
                controller.abort();
                return Promise.reject(new Error('enqueue rejected after synchronous abort'));
              }
              return base.eval(script, n, ...input);
            },
            disconnect: () => {
              enqueueDisconnects += 1;
              throw new Error('enqueue cleanup failed');
            },
          };
        }
        return {
          ...base,
          disconnect: () => {
            settleDisconnects += 1;
            throw new Error('settle cleanup failed');
          },
        };
      });

      const notify = routedExpiry(
        { authority: f.owner, router: f.router, hasLocalSessions: () => false },
        ADJUDICATION_ACTOR,
        { kind: 'adjudicationChanged' },
      );
      await assert.rejects(notify(id, controller.signal), (err: unknown) => {
        assert.ok(err instanceof CommandOutcomeUnknownError);
        assert.equal(err.code, 'outcome_unknown');
        assert.equal(err.requestId, dispatchedRequestId);
        return true;
      });
      await yieldToLoop();
      assert.equal(duplicateCount, 2);
      assert.ok(enqueueDisconnects >= 1);
      assert.ok(settleDisconnects >= 1);
    }

    // Part C: immediate synchronous abort during blpop() cancels queued work via settleForward despite cleanup errors.
    {
      const id = 'notice-immediate-abort-blpop';
      const f = fixture(id);
      await f.create();
      const controller = new AbortController();
      let duplicateCount = 0;
      let settleDisconnects = 0;

      wrapRequestClients(f.transport, (index, base) => {
        duplicateCount = index;
        if (index === 1) {
          return {
            ...base,
            blpop: () => {
              controller.abort();
              return Promise.reject(new Error('blpop rejected after synchronous abort'));
            },
            disconnect: () => {
              throw new Error('blpop cleanup failed');
            },
          };
        }
        return {
          ...base,
          disconnect: () => {
            settleDisconnects += 1;
            throw new Error('settle cleanup failed');
          },
        };
      });

      const notify = routedExpiry(
        { authority: f.owner, router: f.router, hasLocalSessions: () => false },
        ADJUDICATION_ACTOR,
        { kind: 'adjudicationChanged' },
      );
      await assert.rejects(notify(id, controller.signal), (err: unknown) => {
        assert.ok(err instanceof AuthorityError);
        assert.equal(err.code, 'command_expired');
        return true;
      });
      await yieldToLoop();
      assert.equal(duplicateCount, 2);
      assert.ok(settleDisconnects >= 1);
      assert.equal(f.transport.enqueueAttempts, 1);
      assert.equal(f.transport.lists.get(`game:cmd:v2:${id}`)?.length, 0);
      assert.equal(f.transport.records.values().next().value?.status, 'expired');
    }

    assert.deepEqual(unhandled, [], 'already-started promise rejections must be observed on immediate abort');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('rocky-153: single-node TracingCommandRouter over LocalCommandRouter enforces notice signal at admission without interrupting applied work or ordinary routes', async () => {
  const id = 'single-node-tracing-local-notice-signal';
  const baseLog = new InMemoryEventLog();
  let holdAppend = false;
  let appendEntered = latch();
  let appendRelease = latch();
  let holdLoadSince = false;
  const loadEntered = latch();
  const loadRelease = latch();
  let absorbReads = 0;

  const store: EventLog = {
    append: async (g, expectedSeq, events, signal) => {
      if (holdAppend) {
        appendEntered.resolve();
        await appendRelease.promise;
      }
      return baseLog.append(g, expectedSeq, events, signal);
    },
    load: (g, signal) => baseLog.load(g, signal),
    exists: (g, signal) => baseLog.exists(g, signal),
    head: (g, signal) => baseLog.head(g, signal),
    heads: (ids, signal) => baseLog.heads(ids, signal),
    loadSince: async (g, afterSeq, signal) => {
      absorbReads += 1;
      if (holdLoadSince) {
        loadEntered.resolve();
        await loadRelease.promise;
      }
      return baseLog.loadSince(g, afterSeq, signal);
    },
  };

  const authority = new GameAuthority(new InMemoryPubSub(), () => 1_000, store);
  await authority.createGame({
    gameId: id,
    players: { white: 'alice', black: 'bob' },
    rated: false,
    timeControl: { initialMs: 300_000, incrementMs: 0, delayMs: 0, kind: 'increment' },
  });
  const router = new TracingCommandRouter(new LocalCommandRouter(authority));

  // Part A: notice queued behind an earlier local command aborts at admission before absorbDurable DB read.
  holdAppend = true;
  const firstMove = router.route(id, 'alice', { kind: 'move', uci: 'e2e4' });
  await appendEntered.promise;

  const waitingController = new AbortController();
  const waitingNotice = routeAdjudicationNotice(
    router,
    id,
    ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' },
    waitingController.signal,
  );
  await yieldToLoop();
  waitingController.abort();

  holdAppend = false;
  appendRelease.resolve();
  assert.equal((await firstMove).state.ply, 1);
  await assert.rejects(waitingNotice, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.equal(absorbReads, 0, 'waiting notice aborted at admission must not start durable log read');

  // Part B: once notice crosses the apply boundary into absorbDurable, aborting never interrupts it.
  const seeded = Game.fromEvents((await baseLog.load(id)).map((entry) => entry.event));
  const replyMove = seeded.playMove('e7e5', 1_100);
  await baseLog.append(id, 1, replyMove.events);

  holdLoadSince = true;
  const inFlightController = new AbortController();
  const inFlightNotice = routeAdjudicationNotice(
    router,
    id,
    ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' },
    inFlightController.signal,
  );
  await loadEntered.promise;
  inFlightController.abort();
  loadRelease.resolve();
  await inFlightNotice;
  assert.equal(absorbReads, 1);
  assert.equal(authority.getState(id).ply, 2, 'started local absorbDurable completed despite late abort');

  // Part C: ordinary public routes and flag expiry remain uncancelled even if aborted mid-wait.
  holdAppend = true;
  appendEntered = latch();
  appendRelease = latch();
  const blockingMove = router.route(id, 'alice', { kind: 'move', uci: 'd2d4' });
  await appendEntered.promise;

  const expireFlag = routedExpiry(
    { authority, router, hasLocalSessions: () => true },
    FLAG_ACTOR,
    { kind: 'expireFlag' },
  );
  const flagController = new AbortController();
  const pendingFlag = expireFlag(id, flagController.signal);
  await yieldToLoop();
  flagController.abort();

  holdAppend = false;
  appendRelease.resolve();
  assert.equal((await blockingMove).state.ply, 3);
  await assert.rejects(pendingFlag, /Flag expiry refused: not due/);
});

class LeaseTransportRedis {
  now = 0;
  owner: string | null = null;
  expires = 0;
  claimReply: (() => Promise<void>) | undefined;
  renewReply: (() => Promise<void>) | undefined;
  compare: (() => Promise<void>) | undefined;
  consumerDisconnects = 0;
  readonly forward = new ForwardRedis();
  readonly client = this as unknown as Redis;

  current(): string | null {
    return this.now < this.expires ? this.owner : null;
  }

  async set(_key: string, node: string, _ex: string, seconds: number, _nx?: string): Promise<string | null> {
    if (this.current()) return null;
    this.owner = node;
    this.expires = this.now + seconds * 1000;
    await this.claimReply?.();
    return 'OK';
  }

  async get(_key: string): Promise<string | null> {
    return this.current();
  }

  async eval(script: string, n: number, ...input: (string | number)[]): Promise<string | number> {
    if (script.includes("'DEL'")) {
      const node = String(input[n]);
      if (this.current() !== node) return 0;
      if (n === 2 && script.includes("'LLEN'") && this.forward.lists.get(String(input[1]))?.length) return -1;
      this.owner = null;
      return 1;
    }
    if (script.includes("'EXPIRE'")) {
      const node = String(input[n]);
      const seconds = Number(input[n + 1]);
      if (this.current() !== node) return 0;
      this.expires = this.now + seconds * 1000;
      await this.renewReply?.();
      return 1;
    }
    return this.forward.eval(script, n, ...input);
  }

  duplicate(options?: RedisOptions) {
    if (!options) {
      return {
        blpop: () => new Promise<null>(() => undefined),
        disconnect: () => {
          this.consumerDisconnects += 1;
        },
      };
    }
    const base = this.forward.duplicate(options);
    return {
      ...base,
      get: async () => {
        const snapshot = this.current();
        await this.compare?.();
        return snapshot;
      },
    };
  }
}

function realRegistryFixture(gameId: string, opts: { log?: (store: InMemoryEventLog) => EventLog } = {}) {
  const baseLog = new InMemoryEventLog();
  const store = opts.log?.(baseLog) ?? baseLog;
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 1_000, store);
  const redis = new LeaseTransportRedis();
  const registry = new OwnershipRegistry({
    redis: redis.client,
    nodeId: 'owner',
    leaseTtlSec: 30,
    renewalIntervalSec: 15,
    monotonicNow: () => redis.now,
  });
  const consumer = new OwnerCommandConsumer(authority, redis.client);
  consumer.bindOwner('owner');
  const router = new RedisCommandRouter({
    authority,
    registry,
    redis: redis.client,
    nodeId: 'owner',
    forwardTimeoutMs: 1_000,
    consumer,
  });
  return {
    baseLog,
    store,
    authority,
    redis,
    registry,
    consumer,
    router,
    create: () =>
      authority.createGame({
        gameId,
        players: { white: 'alice', black: 'bob' },
        rated: false,
        timeControl: { initialMs: 300_000, incrementMs: 0, delayMs: 0, kind: 'increment' },
      }),
    consume: async (payload: string) => {
      // @ts-expect-error accessing private method for deterministic consumer test
      await consumer.processCommand(payload);
    },
  };
}

test('an explicit no-owner refusal retries discovery once before dispatch without replaying a move', async () => {
  const id = 'owner-released-before-enqueue';
  const f = fixture(id);
  await f.create();
  const evaluate = f.transport.eval.bind(f.transport);
  let attempts = 0;
  f.transport.eval = async (script, n, ...args) => {
    if (script === ENQUEUE_REQUEST) {
      assert.equal(args[2], `game:owner:${id}`);
      if (++attempts === 1) return -1;
    }
    return evaluate(script, n, ...args);
  };
  f.transport.loseResponses = false;
  f.onTimeout(f.consume);
  const result = await f.router.route(id, 'alice', { kind: 'move', uci: 'e2e4' });
  assert.equal(result.state.ply, 1);
  assert.equal(f.claims(), 2);
  assert.equal(f.transport.enqueueAttempts, 1);
});

test('forwarded admission waits for retained lease without replacing a renewal already in progress', async t => {
  const id = 'release-while-renewing';
  const f = realRegistryFixture(id);
  t.after(() => f.consumer.stop());
  await f.create();
  await f.registry.claim(id);
  const ticket = f.registry.captureTicket(id);
  assert.ok(ticket);
  const renewing = latch(), resumed = latch(), checking = latch(), checked = latch();
  f.redis.renewReply = async () => { renewing.resolve(); await resumed.promise; };
  const evaluate = f.redis.eval.bind(f.redis);
  f.redis.eval = async (script, n, ...args) => {
    if (script.includes("'DEL'")) { checking.resolve(); await checked.promise; return -1; }
    return evaluate(script, n, ...args);
  };
  // @ts-expect-error exercise one renewal tick without wall-clock timers
  const renewal = f.registry.renewAll();
  await renewing.promise;
  const release = f.registry.releaseIfCurrent(ticket, `game:cmd:v2:${id}`);
  assert.equal(f.registry.isTicketCurrent(ticket), true);
  resumed.resolve();
  await renewal;
  await checking.promise;
  const requestId = randomUUID();
  const payload = JSON.stringify({ version: 2, gameId: id, requestId, userId: 'alice',
    cmd: { kind: 'move', uci: 'e2e4' }, responseKey: 'retained-reply' });
  await evaluate(ENQUEUE_REQUEST, 2, requestKey(requestId), `game:cmd:v2:${id}`, payload, 5000, 30000);
  const processing = f.consume(payload);
  await yieldToLoop();
  checked.resolve();
  assert.equal(await release, false);
  await processing;
  assert.equal(f.registry.isTicketCurrent(ticket), true);
  assert.equal(f.authority.getState(id).ply, 1);
});

test('an expired move after an uncertain notice release still drains the restored lease', async (t) => {
  const id = 'expired-after-uncertain-release';
  const f = realRegistryFixture(id);
  t.after(() => f.consumer.stop());
  await f.create();
  await f.registry.claim(id);
  const ticket = f.registry.captureTicket(id);
  assert.ok(ticket);
  // @ts-expect-error park the cancelled notice without racing real timers
  f.router.parkCancelledNoticeTicket(ticket);
  const evaluate = f.redis.eval.bind(f.redis);
  f.redis.eval = async (script, n, ...args) => {
    if (script.includes("'DEL'")) throw new Error('lost release reply');
    return evaluate(script, n, ...args);
  };
  await assert.rejects(f.registry.releaseIfCurrent(ticket, `game:cmd:v2:${id}`), /lost release/);
  f.redis.eval = async (script, n, ...args) => n === 3 ? 'expired' : evaluate(script, n, ...args);
  await f.consume(JSON.stringify({ version: 2, requestId: randomUUID(), gameId: id,
    userId: 'alice', cmd: { kind: 'resign' }, responseKey: 'expired-reply' }));
  assert.equal(f.registry.ownedCount, 0);
  assert.equal(f.redis.current(), null);
  assert.equal(f.consumer.isConsuming(id), false);
});

for (const queuedPlayer of [false, true]) {
test(`expired forward with cancelled notice retains the lease only for a queued player: ${queuedPlayer}`, async (t) => {
  const id = 'expired-forward-during-notice';
  const entered = latch();
  const release = latch();
  const f = realRegistryFixture(id);
  t.after(() => f.consumer.stop());
  await f.create();
  const load = f.baseLog.load.bind(f.baseLog);
  f.baseLog.load = async (...args) => {
    entered.resolve();
    await release.promise;
    return load(...args);
  };
  const starting = latch();
  const expire = latch();
  const evaluate = f.redis.eval.bind(f.redis);
  f.redis.eval = async (script, n, ...args) => {
    if (n !== 3) return evaluate(script, n, ...args);
    starting.resolve();
    await expire.promise;
    return 'expired';
  };
  const controller = new AbortController();
  const notice = assert.rejects(routeAdjudicationNotice(f.router, id, ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' }, controller.signal), e => e === controller.signal.reason);
  await entered.promise;
  const forwarded = f.consume(JSON.stringify({ version: 2, requestId: randomUUID(), gameId: id,
    userId: 'alice', cmd: { kind: 'resign' }, responseKey: 'expired-reply' }));
  controller.abort();
  release.resolve();
  await starting.promise;
  await notice;
  assert.equal(f.redis.current(), 'owner', 'retain while START_REQUEST is in flight');
  const queue = `game:cmd:v2:${id}`;
  const playerId = randomUUID();
  const player = JSON.stringify({ version: 2, requestId: playerId, gameId: id,
    userId: 'alice', cmd: { kind: 'move', uci: 'e2e4' }, responseKey: 'player-reply' });
  if (queuedPlayer) {
    const previous = f.redis.eval.bind(f.redis);
    f.redis.eval = async (script, n, ...args) => {
      if (script.includes("'DEL'")) {
        // The player arrives after the last handler drains, just before the release script runs.
        await evaluate(ENQUEUE_REQUEST, 2, requestKey(playerId), queue, player, 5000, 30000);
      }
      return previous(script, n, ...args);
    };
  }
  expire.resolve();
  await forwarded;
  if (queuedPlayer) {
    assert.equal(f.redis.current(), 'owner');
    assert.equal(f.consumer.isConsuming(id), true);
    f.redis.eval = evaluate;
    assert.equal(f.redis.forward.lists.get(queue)?.shift(), player);
    await f.consume(player);
    assert.equal(f.authority.getState(id).ply, 1);
    assert.equal(f.registry.holdsValidLease(id), true);
    return;
  }
  assert.equal(f.registry.ownedCount, 0);
  assert.equal(f.redis.current(), null);
  assert.equal((await load(id)).length, 1);
});
}

test('2593244c: cancelled adjudicationChanged notice after claimOwnership releases newly acquired lease without leaking', async (t) => {
  // Part A: abort while claimOwnership is in-flight releases the newly acquired lease and stops consumer.
  {
    const id = 'notice-abort-during-claim';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();

    const claimEntered = latch();
    const claimRelease = latch();
    f.redis.claimReply = async () => {
      claimEntered.resolve();
      await claimRelease.promise;
    };

    const controller = new AbortController();
    const pending = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await claimEntered.promise;
    controller.abort();
    claimRelease.resolve();

    await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.holdsValidLease(id), false);
    assert.equal(f.registry.captureTicket(id), undefined);
    assert.equal(f.registry.ownedCount, 0);
    assert.equal(f.consumer.isConsuming(id), false);
    assert.equal(f.redis.current(), null);
  }

  // Part B: abort during rehydrateIfStale after claimOwnership acquired a new lease releases it cleanly.
  {
    const id = 'notice-abort-during-rehydrate';
    const loadEntered = latch();
    const loadRelease = latch();
    let holdLoad = true;
    const f = realRegistryFixture(id, {
      log: (base) => ({
        exists: (g, s) => base.exists(g, s),
        head: (g, s) => base.head(g, s),
        heads: (ids, s) => base.heads(ids, s),
        append: (g, seq, ev, s) => base.append(g, seq, ev, s),
        loadSince: (g, seq, s) => base.loadSince(g, seq, s),
        load: async (g, s) => {
          if (holdLoad) {
            loadEntered.resolve();
            await loadRelease.promise;
          }
          return base.load(g, s);
        },
      }),
    });
    t.after(() => f.consumer.stop());
    await f.create();

    const controller = new AbortController();
    const pending = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await loadEntered.promise;
    controller.abort();
    holdLoad = false;
    loadRelease.resolve();

    await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.holdsValidLease(id), false);
    assert.equal(f.registry.captureTicket(id), undefined);
    assert.equal(f.registry.ownedCount, 0);
    assert.equal(f.consumer.isConsuming(id), false);
    assert.equal(f.redis.current(), null);
  }

  // Part C: abort during validateTicket after claimOwnership acquired a new lease releases it cleanly.
  {
    const id = 'notice-abort-during-validate';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();

    const compareEntered = latch();
    const compareRelease = latch();
    f.redis.compare = async () => {
      compareEntered.resolve();
      await compareRelease.promise;
    };

    const controller = new AbortController();
    const pending = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await compareEntered.promise;
    controller.abort();
    compareRelease.resolve();

    await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.holdsValidLease(id), false);
    assert.equal(f.registry.captureTicket(id), undefined);
    assert.equal(f.registry.ownedCount, 0);
    assert.equal(f.consumer.isConsuming(id), false);
    assert.equal(f.redis.current(), null);
  }

  // Part D: when another node owns the game, abort after claimOwnership preserves forward/transport rules.
  {
    const id = 'notice-abort-unowned-after-claim';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();
    f.redis.owner = 'remote-owner';
    f.redis.expires = 30_000;

    const controller = new AbortController();
    const origClaim = f.registry.claim.bind(f.registry);
    f.registry.claim = async (gameId: string) => {
      const res = await origClaim(gameId);
      controller.abort();
      return res;
    };

    const pending = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.redis.forward.enqueueAttempts, 0);
    assert.equal(f.redis.current(), 'remote-owner');
  }
});

test('2593244c: cancellation race preserves concurrent legitimate route, fast-path, existing lease, consumer, and replacement ticket', async (t) => {
  // Race A: concurrent legitimate route queued behind notice in OwnershipRegistry operationLane.
  {
    const id = 'notice-race-queued-route';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();

    const claimEntered = latch();
    const claimRelease = latch();
    f.redis.claimReply = async () => {
      claimEntered.resolve();
      await claimRelease.promise;
    };

    const controller = new AbortController();
    const notice = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await claimEntered.promise;

    // Legitimate player move sees holdsValidLease === false and queues behind the notice's claim.
    const move = f.router.route(id, 'alice', { kind: 'move', uci: 'e2e4' });
    await yieldToLoop();

    controller.abort();
    claimRelease.resolve();

    await assert.rejects(notice, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    const moveResult = await move;
    assert.equal(moveResult.state.ply, 1);
    assert.equal(f.registry.holdsValidLease(id), true);
    assert.equal(f.consumer.isConsuming(id), true);
    assert.equal(f.redis.current(), 'owner');
  }

  // Race B: concurrent fast-path route shares the newly acquired lease (both in-flight and already-completed).
  {
    // B1: concurrent fast-path route still in-flight when notice aborts.
    const id = 'notice-race-fast-path-inflight';
    const loadEntered = latch();
    const loadRelease = latch();
    let holdFirstLoad = true;
    const f = realRegistryFixture(id, {
      log: (base) => ({
        exists: (g, s) => base.exists(g, s),
        head: (g, s) => base.head(g, s),
        heads: (ids, s) => base.heads(ids, s),
        append: (g, seq, ev, s) => base.append(g, seq, ev, s),
        loadSince: (g, seq, s) => base.loadSince(g, seq, s),
        load: async (g, s) => {
          if (holdFirstLoad) {
            holdFirstLoad = false;
            loadEntered.resolve();
            await loadRelease.promise;
          }
          return base.load(g, s);
        },
      }),
    });
    t.after(() => f.consumer.stop());
    await f.create();

    const controller = new AbortController();
    const notice = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await loadEntered.promise;
    const ticket = f.registry.captureTicket(id);
    assert.ok(ticket);

    // Concurrent fast-path move shares the same claim while rehydration is in-flight.
    const move = f.router.route(id, 'alice', { kind: 'move', uci: 'e2e4' });
    await yieldToLoop();

    controller.abort();
    loadRelease.resolve();
    await assert.rejects(notice, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal((await move).state.ply, 1);
    assert.equal(f.registry.isTicketCurrent(ticket), true);
    assert.equal(f.redis.current(), 'owner');
  }

  {
    // B2: concurrent fast-path route already completed using the newly acquired lease before notice aborts.
    const id = 'notice-race-fast-path-completed';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();

    const postClaimEntered = latch();
    const postClaimRelease = latch();
    const origClaim = f.registry.claim.bind(f.registry);
    f.registry.claim = async (gameId: string) => {
      const res = await origClaim(gameId);
      postClaimEntered.resolve();
      await postClaimRelease.promise;
      return res;
    };

    const controller = new AbortController();
    const notice = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await postClaimEntered.promise;
    const ticket = f.registry.captureTicket(id);
    assert.ok(ticket);

    // Concurrent fast-path move completes entirely before notice checks abort after claimOwnership.
    const moveResult = await f.router.route(id, 'alice', { kind: 'move', uci: 'e2e4' });
    assert.equal(moveResult.state.ply, 1);

    controller.abort();
    postClaimRelease.resolve();
    await assert.rejects(notice, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.isTicketCurrent(ticket), true);
    assert.equal(f.redis.current(), 'owner');
  }

  // Race C: concurrent claim acquired lease while notice awaited authority.knows (acquiredNew === false).
  {
    const id = 'notice-race-knows-renewal';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();

    const knowsEntered = latch();
    const knowsRelease = latch();
    const origKnows = f.authority.knows.bind(f.authority);
    f.authority.knows = async (g: string) => {
      knowsEntered.resolve();
      await knowsRelease.promise;
      return origKnows(g);
    };

    const controller = new AbortController();
    const notice = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await knowsEntered.promise;

    // Concurrent legitimate move claims ownership while notice is in knows().
    const moveResult = await f.router.route(id, 'alice', { kind: 'move', uci: 'e2e4' });
    assert.equal(moveResult.state.ply, 1);
    const ticket = f.registry.captureTicket(id);
    assert.ok(ticket);

    // Abort notice during renewLease inside claimOwnership.
    const renewEntered = latch();
    const renewRelease = latch();
    f.redis.renewReply = async () => {
      renewEntered.resolve();
      await renewRelease.promise;
    };
    knowsRelease.resolve();
    await renewEntered.promise;
    controller.abort();
    renewRelease.resolve();

    await assert.rejects(notice, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.isTicketCurrent(ticket), true);
    assert.equal(f.redis.current(), 'owner');
  }

  // Race D: concurrent OwnerCommandConsumer active command is preserved when notice aborts.
  {
    const id = 'notice-race-consumer-active';
    const loadEntered = latch();
    const loadRelease = latch();
    let holdFirstLoad = true;
    const f = realRegistryFixture(id, {
      log: (base) => ({
        exists: (g, s) => base.exists(g, s),
        head: (g, s) => base.head(g, s),
        heads: (ids, s) => base.heads(ids, s),
        loadSince: (g, seq, s) => base.loadSince(g, seq, s),
        load: async (g, s) => {
          if (holdFirstLoad) {
            holdFirstLoad = false;
            loadEntered.resolve();
            await loadRelease.promise;
          }
          return base.load(g, s);
        },
        append: (g, seq, ev, s) => base.append(g, seq, ev, s),
      }),
    });
    t.after(() => f.consumer.stop());
    await f.create();

    const controller = new AbortController();
    const notice = routeAdjudicationNotice(
      f.router,
      id,
      ADJUDICATION_ACTOR,
      { kind: 'adjudicationChanged' },
      controller.signal,
    );
    await loadEntered.promise;
    const ticket = f.registry.captureTicket(id);
    assert.ok(ticket);

    // Enqueue a forwarded command and start OwnerCommandConsumer processing it.
    const requestId = `remote-${randomUUID()}`;
    const respKey = `game:resp:${requestId}`;
    const payload = JSON.stringify({
      version: 2,
      requestId,
      gameId: id,
      userId: 'alice',
      cmd: { kind: 'move', uci: 'e2e4' },
      responseKey: respKey,
    });
    await f.redis.eval(ENQUEUE_REQUEST, 2, requestKey(requestId), `game:cmd:v2:${id}`, payload, 5000, 30000);
    const processing = f.consume(payload);
    await yieldToLoop();
    assert.equal(f.consumer.hasActiveWork(id), true);

    controller.abort();
    loadRelease.resolve();
    await assert.rejects(notice, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.isTicketCurrent(ticket), true);
    assert.equal(f.redis.current(), 'owner');

    await processing;
    assert.equal(f.authority.getState(id).ply, 1);
  }

  // Race E: releaseIfCurrent refuses stale ticket identity and releases only current uncontested ticket.
  {
    const id = 'notice-race-ticket-identity';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    const c1 = await f.registry.claim(id);
    assert.equal(c1.owned, true);
    assert.equal(c1.acquiredNew, true);
    const t1 = c1.ticket!;

    await f.registry.release(id);
    const c2 = await f.registry.claim(id);
    assert.equal(c2.owned, true);
    assert.equal(c2.acquiredNew, true);
    const t2 = c2.ticket!;
    assert.notEqual(t1.claimGeneration, t2.claimGeneration);

    assert.equal(await f.registry.releaseIfCurrent(t1), false, 'stale ticket must never release replacement claim');
    assert.equal(f.registry.isTicketCurrent(t2), true);
    assert.equal(f.redis.current(), 'owner');

    assert.equal(await f.registry.releaseIfCurrent(t2), true, 'current uncontested ticket releases cleanly');
    assert.equal(f.registry.holdsValidLease(id), false);
    assert.equal(f.redis.current(), null);
  }

  // Race F: two overlapping notice admissions both aborting before real command execution do not leak a renewable lease.
  {
    // F1: both notices enter fallback claimOwnership; both abort before execution -> lease released cleanly.
    const id = 'notice-race-two-notices-claim-abort';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();

    const claimEntered = latch();
    const claimRelease = latch();
    let pauseClaim = true;
    f.redis.claimReply = async () => {
      if (pauseClaim) {
        pauseClaim = false;
        claimEntered.resolve();
        await claimRelease.promise;
      }
    };

    const c1 = new AbortController();
    const c2 = new AbortController();
    const n1 = routeAdjudicationNotice(f.router, id, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' }, c1.signal);
    await claimEntered.promise;

    const n2 = routeAdjudicationNotice(f.router, id, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' }, c2.signal);
    await yieldToLoop();

    c1.abort();
    c2.abort();
    claimRelease.resolve();

    await assert.rejects(n1, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    await assert.rejects(n2, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.holdsValidLease(id), false);
    assert.equal(f.registry.captureTicket(id), undefined);
    assert.equal(f.registry.ownedCount, 0);
    assert.equal(f.consumer.isConsuming(id), false);
    assert.equal(f.redis.current(), null);
  }

  {
    // F2: notice 1 acquires new lease and pauses in rehydrateIfStale; notice 2 enters fast path; both abort -> lease released cleanly.
    const id = 'notice-race-two-notices-fastpath-abort';
    const loadEntered = latch();
    const loadRelease = latch();
    let holdFirstLoad = true;
    const f = realRegistryFixture(id, {
      log: (base) => ({
        exists: (g, s) => base.exists(g, s),
        head: (g, s) => base.head(g, s),
        heads: (ids, s) => base.heads(ids, s),
        append: (g, seq, ev, s) => base.append(g, seq, ev, s),
        loadSince: (g, seq, s) => base.loadSince(g, seq, s),
        load: async (g, s) => {
          if (holdFirstLoad) {
            holdFirstLoad = false;
            loadEntered.resolve();
            await loadRelease.promise;
          }
          return base.load(g, s);
        },
      }),
    });
    t.after(() => f.consumer.stop());
    await f.create();

    const c1 = new AbortController();
    const c2 = new AbortController();
    const n1 = routeAdjudicationNotice(f.router, id, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' }, c1.signal);
    await loadEntered.promise;

    const n2 = routeAdjudicationNotice(f.router, id, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' }, c2.signal);
    await yieldToLoop();

    c1.abort();
    c2.abort();
    loadRelease.resolve();

    await assert.rejects(n1, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    await assert.rejects(n2, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(f.registry.holdsValidLease(id), false);
    assert.equal(f.registry.captureTicket(id), undefined);
    assert.equal(f.registry.ownedCount, 0);
    assert.equal(f.consumer.isConsuming(id), false);
    assert.equal(f.redis.current(), null);
  }

  {
    // F3: notice 1 aborts while overlapping notice 2 proceeds into execution -> lease is preserved for notice 2.
    const id = 'notice-race-two-notices-one-executes';
    const loadEntered = latch();
    const loadRelease = latch();
    let holdFirstLoad = true;
    const f = realRegistryFixture(id, {
      log: (base) => ({
        exists: (g, s) => base.exists(g, s),
        head: (g, s) => base.head(g, s),
        heads: (ids, s) => base.heads(ids, s),
        append: (g, seq, ev, s) => base.append(g, seq, ev, s),
        loadSince: (g, seq, s) => base.loadSince(g, seq, s),
        load: async (g, s) => {
          if (holdFirstLoad) {
            holdFirstLoad = false;
            loadEntered.resolve();
            await loadRelease.promise;
          }
          return base.load(g, s);
        },
      }),
    });
    t.after(() => f.consumer.stop());
    await f.create();

    const c1 = new AbortController();
    const c2 = new AbortController();
    const n1 = routeAdjudicationNotice(f.router, id, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' }, c1.signal);
    await loadEntered.promise;
    const ticket = f.registry.captureTicket(id);
    assert.ok(ticket);

    const n2 = routeAdjudicationNotice(f.router, id, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' }, c2.signal);
    await yieldToLoop();

    c1.abort();
    loadRelease.resolve();

    await assert.rejects(n1, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    await n2;
    assert.equal(f.registry.isTicketCurrent(ticket), true);
    assert.equal(f.redis.current(), 'owner');
  }
});

test('0d89e712: AdjudicationWorker + routedAdjudicationChange clean shutdown cancellation records zero failures/errors and leaks no lease', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = randomUUID();
  const opId = randomUUID();
  const executorId = randomUUID();
  const f = realRegistryFixture(id);
  await f.create();

  let claimable = true;
  let settled = false;
  let released = false;
  const store: AdjudicationWorkStore = {
    listClaimableAdjudications: async () => (claimable ? [{ gameId: id, operationId: opId, generation: '0' }] : []),
    listReleasableStops: async (_limit, _minAgeMs, excludeGameIds) =>
      settled && !released && !excludeGameIds.includes(id) ? [{ gameId: id, stopOperationId: opId }] : [],
    claimAdjudication: async (params) => {
      claimable = false;
      return new AdjudicationClaimGrant({
        gameId: params.gameId,
        operationId: params.operationId,
        claimId: randomUUID(),
        executorId: params.executorId,
        generation: params.expectedGeneration,
        leaseUntil: new Date(10_000),
        leaseRemainingMs: 10_000,
        capability: Buffer.alloc(32, 1),
      });
    },
    renewAdjudication: async () => {
      throw new Error('not expected');
    },
    createProofJob: async (_g, op) => op,
    stepProofJob: (operationId) => ({
      operationId,
      status: 'ready',
      workCompleted: 1,
      deltaWork: 1,
      slicesExecuted: 1,
      handlesReady: true,
    }),
    escalateProofJob: () => false,
    concludeUnresolvedProofJob: (operationId) => ({
      operationId,
      status: 'ready',
      workCompleted: 0,
      deltaWork: 0,
      slicesExecuted: 0,
      handlesReady: true,
    }),
    retainedResolutionAt: () => undefined,
    settleAdjudication: async (params) => {
      settled = true;
      return {
        gameId: params.gameId,
        operationId: params.operationId,
        startedSeq: 1,
        finalSeq: 1,
        eventCount: 1,
        completedAt: 1_000,
        resolvedEvent: {
          type: 'AdjudicationResolved',
          gameId: params.gameId,
          operationId: params.operationId,
          startedSeq: 1,
          at: 1_000,
          rulesVersion: 'rocky-adjudication@1',
          effects: [],
        },
      };
    },
    cancelProofJob: () => {},
    evictProofJob: () => true,
    releaseClocks: async (params) => {
      released = true;
      return {
        gameId: params.gameId,
        releaseRequestId: params.releaseRequestId,
        stopOperationId: params.expectedStopOperationId ?? opId,
        releaseSeq: 2,
        at: params.at,
        flagDueMs: null,
        pregameDueMs: null,
      };
    },
  };

  let failures = 0;
  const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (msg, fields) => {
      errorLogs.push({ msg, fields });
    },
    child: () => logger,
  };

  const claimEntered = latch();
  const claimRelease = latch();
  let holdFirstClaim = true;
  f.redis.claimReply = async () => {
    if (holdFirstClaim) {
      holdFirstClaim = false;
      claimEntered.resolve();
      await claimRelease.promise;
    }
  };

  const worker = new AdjudicationWorker({
    store,
    executorId,
    publishWaitMs: 5_000,
    leaseMs: 10_000,
    pollMs: 100,
    releaseGraceMs: 0,
    now: () => 1_000,
    publish: routedAdjudicationChange({
      authority: f.authority,
      router: f.router,
      ownership: f.registry,
      hasLocalSessions: () => false,
    }),
    failuresCounter: { inc: (n = 1) => { failures += n; } },
    logger,
  });

  try {
    const pass1 = worker.runPass();
    await waitForLatch(claimEntered, 'worker notice claim to enter');
    const stopping = worker.stop();
    claimRelease.resolve();
    await stopping;
    await pass1;

    assert.equal(failures, 0, 'clean shutdown cancellation must not increment failuresCounter');
    assert.equal(errorLogs.length, 0, 'clean shutdown cancellation must not log errors');
    assert.equal(worker.unpublishedCount, 1, 'FIFO notice must remain queued for restart');
    assert.equal(released, false, 'clock release must remain blocked while notice is unpublished');
    assert.equal(f.registry.holdsValidLease(id), false, 'newly acquired lease must be released on cancel');
    assert.equal(f.redis.current(), null, 'Redis owner key must be deleted on cancel');

    worker.start();
    const pass2 = await worker.runPass();
    assert.equal(pass2.released, 1);
    assert.equal(worker.unpublishedCount, 0);
    assert.equal(released, true);
    assert.equal(failures, 0);
    assert.equal(errorLogs.length, 0);
  } finally {
    claimRelease.resolve();
    await worker.stop();
    f.consumer.stop();
    t.mock.timers.reset();
  }
});

test('2593244c/0d89e712: Redis release failure on cancelled notice invalidates local lease, preserves AbortSignal/worker quietness, and logs bounded diagnostic', async (t) => {
  // Part A: direct routeAdjudicationNotice preserves exact signal.reason despite Redis DEL rejection.
  {
    const id = 'notice-cancel-release-err-direct';
    const f = realRegistryFixture(id);
    t.after(() => f.consumer.stop());
    await f.create();

    const claimEntered = latch();
    const claimRelease = latch();
    f.redis.claimReply = async () => {
      claimEntered.resolve();
      await claimRelease.promise;
    };

    const origEval = f.redis.eval.bind(f.redis);
    f.redis.eval = async (script, n, ...input) => {
      if (script.includes("'DEL'")) {
        throw new Error('simulated redis DEL failure');
      }
      return origEval(script, n, ...input);
    };

    const consoleErrors: unknown[][] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args);
    };

    try {
      const controller = new AbortController();
      const pending = routeAdjudicationNotice(
        f.router,
        id,
        ADJUDICATION_ACTOR,
        { kind: 'adjudicationChanged' },
        controller.signal,
      );
      await claimEntered.promise;
      controller.abort();
      claimRelease.resolve();

      await assert.rejects(pending, (err: unknown) => err === controller.signal.reason);
      assert.equal(f.registry.holdsValidLease(id), false, 'local lease must remain invalidated');
      assert.equal(f.registry.captureTicket(id), undefined);
      assert.equal(f.consumer.isConsuming(id), true, 'a surviving Redis owner must still receive moves');
      const requestId = randomUUID();
      const payload = JSON.stringify({ version: 2, gameId: id, requestId, userId: 'alice',
        cmd: { kind: 'move', uci: 'e2e4' }, responseKey: 'surviving-reply' });
      await origEval(ENQUEUE_REQUEST, 2, requestKey(requestId), `game:cmd:v2:${id}`, payload, 5000, 30000);
      await f.consume(payload);
      assert.equal(f.authority.getState(id).ply, 1);
      assert.equal(f.registry.holdsValidLease(id), true);
      assert.equal(consoleErrors.length, 1);
      assert.equal(String(consoleErrors[0]![0]).includes(id), true);
      assert.equal(String(consoleErrors[0]![1]).includes('simulated redis DEL failure'), true);
    } finally {
      console.error = origConsoleError;
    }
  }

  // Part B: AdjudicationWorker clean shutdown cancellation with failing Redis DEL does not count as publication failure.
  {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const id = randomUUID();
    const opId = randomUUID();
    const executorId = randomUUID();
    const f = realRegistryFixture(id);
    await f.create();

    let claimable = true;
    let settled = false;
    let released = false;
    const store: AdjudicationWorkStore = {
      listClaimableAdjudications: async () => (claimable ? [{ gameId: id, operationId: opId, generation: '0' }] : []),
      listReleasableStops: async (_limit, _minAgeMs, excludeGameIds) =>
        settled && !released && !excludeGameIds.includes(id) ? [{ gameId: id, stopOperationId: opId }] : [],
      claimAdjudication: async (params) => {
        claimable = false;
        return new AdjudicationClaimGrant({
          gameId: params.gameId,
          operationId: params.operationId,
          claimId: randomUUID(),
          executorId: params.executorId,
          generation: params.expectedGeneration,
          leaseUntil: new Date(10_000),
          leaseRemainingMs: 10_000,
          capability: Buffer.alloc(32, 1),
        });
      },
      renewAdjudication: async () => {
        throw new Error('not expected');
      },
      createProofJob: async (_g, op) => op,
      stepProofJob: (operationId) => ({
        operationId,
        status: 'ready',
        workCompleted: 1,
        deltaWork: 1,
        slicesExecuted: 1,
        handlesReady: true,
      }),
      escalateProofJob: () => false,
      concludeUnresolvedProofJob: (operationId) => ({
        operationId,
        status: 'ready',
        workCompleted: 0,
        deltaWork: 0,
        slicesExecuted: 0,
        handlesReady: true,
      }),
      retainedResolutionAt: () => undefined,
      settleAdjudication: async (params) => {
        settled = true;
        return {
          gameId: params.gameId,
          operationId: params.operationId,
          startedSeq: 1,
          finalSeq: 1,
          eventCount: 1,
          completedAt: 1_000,
          resolvedEvent: {
            type: 'AdjudicationResolved',
            gameId: params.gameId,
            operationId: params.operationId,
            startedSeq: 1,
            at: 1_000,
            rulesVersion: 'rocky-adjudication@1',
            effects: [],
          },
        };
      },
      cancelProofJob: () => {},
      evictProofJob: () => true,
      releaseClocks: async (params) => {
        released = true;
        return {
          gameId: params.gameId,
          releaseRequestId: params.releaseRequestId,
          stopOperationId: params.expectedStopOperationId ?? opId,
          releaseSeq: 2,
          at: params.at,
          flagDueMs: null,
          pregameDueMs: null,
        };
      },
    };

    let failDel = true;
    const origEval = f.redis.eval.bind(f.redis);
    f.redis.eval = async (script, n, ...input) => {
      if (failDel && script.includes("'DEL'")) {
        throw new Error('simulated redis DEL outage');
      }
      return origEval(script, n, ...input);
    };

    const claimEntered = latch();
    const claimRelease = latch();
    let holdFirstClaim = true;
    f.redis.claimReply = async () => {
      if (holdFirstClaim) {
        holdFirstClaim = false;
        claimEntered.resolve();
        await claimRelease.promise;
      }
    };

    let failures = 0;
    const errorLogs: Array<{ msg: string; fields?: LogFields }> = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (msg, fields) => {
        errorLogs.push({ msg, fields });
      },
      child: () => logger,
    };

    const consoleErrors: unknown[][] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args);
    };

    const worker = new AdjudicationWorker({
      store,
      executorId,
      publishWaitMs: 5_000,
      leaseMs: 10_000,
      pollMs: 100,
      releaseGraceMs: 0,
      now: () => 1_000,
      publish: routedAdjudicationChange({
        authority: f.authority,
        router: f.router,
        ownership: f.registry,
        hasLocalSessions: () => false,
      }),
      failuresCounter: { inc: (n = 1) => { failures += n; } },
      logger,
    });

    try {
      const pass1 = worker.runPass();
      await waitForLatch(claimEntered, 'worker notice claim to enter');
      const stopping = worker.stop();
      claimRelease.resolve();
      await stopping;
      await pass1;

      assert.equal(failures, 0, 'Redis DEL cleanup error must not be counted as publication failure');
      assert.equal(errorLogs.length, 0, 'Redis DEL cleanup error must not produce worker publication error logs');
      assert.equal(worker.unpublishedCount, 1);
      assert.equal(released, false);
      assert.equal(f.registry.holdsValidLease(id), false, 'local lease must be invalidated even when DEL fails');
      assert.equal(f.consumer.isConsuming(id), true);
      assert.equal(consoleErrors.length, 1);
      assert.equal(String(consoleErrors[0]![1]).includes('simulated redis DEL outage'), true);

      failDel = false;
      worker.start();
      const pass2 = await worker.runPass();
      assert.equal(pass2.released, 1);
      assert.equal(worker.unpublishedCount, 0);
      assert.equal(released, true);
    } finally {
      console.error = origConsoleError;
      claimRelease.resolve();
      await worker.stop();
      f.consumer.stop();
      t.mock.timers.reset();
    }
  }
});

test('2593244c: cancellation before apply with shared generation preserves concurrent committed AuthorityCommitError identity and lease', async (t) => {
  const id = 'notice-cancel-shared-unknown-commit';
  const loadEntered = latch();
  const loadRelease = latch();
  let holdFirstLoad = true;
  let loseNextAppendAck = false;
  const f = realRegistryFixture(id, {
    log: (base) => ({
      exists: (g, s) => base.exists(g, s),
      head: (g, s) => base.head(g, s),
      heads: (ids, s) => base.heads(ids, s),
      loadSince: (g, seq, s) => base.loadSince(g, seq, s),
      load: async (g, s) => {
        if (holdFirstLoad) {
          holdFirstLoad = false;
          loadEntered.resolve();
          await loadRelease.promise;
        }
        return base.load(g, s);
      },
      append: async (g, seq, ev, s) => {
        const res = await base.append(g, seq, ev, s);
        if (loseNextAppendAck) {
          loseNextAppendAck = false;
          throw new Error('commit acknowledgement lost');
        }
        return res;
      },
    }),
  });
  t.after(() => f.consumer.stop());
  await f.create();

  const controller = new AbortController();
  const notice = routeAdjudicationNotice(
    f.router,
    id,
    ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' },
    controller.signal,
  );
  await loadEntered.promise;
  const ticket = f.registry.captureTicket(id);
  assert.ok(ticket);

  // Concurrent real move shares the generation and waits behind rehydration, then hits AuthorityCommitError.
  loseNextAppendAck = true;
  const move = f.router.route(id, 'alice', { kind: 'move', uci: 'e2e4' });
  await yieldToLoop();

  controller.abort();
  loadRelease.resolve();

  await assert.rejects(notice, (err: unknown) => err === controller.signal.reason);
  await assert.rejects(move, (err: unknown) => {
    assert.ok(err instanceof AuthorityCommitError);
    assert.ok(err.requestId.startsWith('local-'));
    return true;
  });
  assert.equal(f.registry.isTicketCurrent(ticket), true);
  assert.equal(f.redis.current(), 'owner');
  assert.equal((await f.baseLog.load(id)).length, 2, 'real committed move must remain in durable log');
});
