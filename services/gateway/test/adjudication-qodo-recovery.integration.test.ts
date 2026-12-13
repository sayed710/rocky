/**
 * @packageDocumentation
 * Regressions for Bug 40525c29-c864-49eb-b63a-985553d3546a (resync ownership recovery)
 * and Bug 8452095c-1f35-4393-89b1-4ab83f04ea0d (forwarded adjudication notice eviction)
 * on real PostgreSQL + Redis (Issue #124, ADR-0176).
 *
 * Gated behind REDIS_URL and DATABASE_URL; zero-skip in CI.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import {
  Game,
  prepareAuthoritativeCommand,
  type AdjudicationStartedEvent,
  type TimeControl,
} from '@chess-platform/game';
import {
  ADJUDICATION_ACTOR,
  AuthorityError,
  FLAG_ACTOR,
  GameAuthority,
  InMemoryConnection,
  InMemoryEventLog,
  InMemoryPubSub,
  LocalCommandRouter,
  RealtimeGateway,
  gameChannel,
  type AdjudicationAdmission,
  type ApplyResult,
  type CommandRouter,
  type EventLog,
  type PubSub,
  type TokenVerifier,
} from '@chess-platform/realtime-gateway';
import {
  PgAdjudicationStore,
  PostgresEventStore,
  migrate,
  migrationsDir,
} from '@chess-platform/persistence/pg';
import { withTestDatabase, type TestDatabase } from '@chess-platform/persistence/test-support';
import { OwnershipRegistry, ownerKey } from '../src/ownership.js';
import { OwnerCommandConsumer, RedisCommandRouter } from '../src/command-forwarder.js';
import { createRedisPubSub } from '../src/redis-pubsub.js';
import { AdjudicationResync } from '../src/adjudication-resync.js';
import { AdjudicationWorker, routedAdjudicationChange, type AdjudicationChange } from '../src/adjudication-worker.js';
import { routedExpiry } from '../src/deadline-expiry.js';

type Pool = TestDatabase['pool'];

const REDIS_URL = process.env['REDIS_URL'];
const DATABASE_URL = process.env['DATABASE_URL'];
const stackTest = (name: string, fn: () => Promise<void>): void => {
  (REDIS_URL && DATABASE_URL ? test : test.skip)(name, { timeout: 120_000 }, fn);
};

const TC: TimeControl = { initialMs: 180_000, incrementMs: 2_000, delayMs: 0, kind: 'increment' };
const FEN_MATE1 = '7k/4Q3/6K1/8/8/8/8/8 w - - 0 1';
// Closed-graph fixture from packages/game/test/adjudication-domain.test.ts (Correction 3).
const FEN_CLOSED_DEAD = 'Bb2kb2/bKp1p1p1/1pP1P1P1/1P6/p5P1/P7/8/8 b - - 0 1';
// Family C residual-search fixture from packages/chess-core/test/unwinnability.test.ts (Line 137).
const FEN_FAMILY_C_LINE137 = '1k6/1P5p/BP3p2/1P6/8/8/5PKP/8 b - - 0 1';
// Corpus Line 15 dead-root fixture from docs/adr/0168-general-unwinnability-analysis-prototype.md.
const FEN_CORPUS_LINE15 = 'Bb1k1b2/bKp1p1p1/1pP1P1P1/1P6/p5P1/P7/8/8 w - - 0 1';

class SimpleTokenVerifier implements TokenVerifier {
  verify(token: string): { readonly userId: string } | null {
    return token.startsWith('token-') ? { userId: token.slice('token-'.length) } : null;
  }
}

interface NodeHarness {
  readonly nodeId: string;
  readonly authority: GameAuthority;
  readonly registry: OwnershipRegistry;
  readonly consumer: OwnerCommandConsumer;
  readonly router: RedisCommandRouter;
  readonly gateway: RealtimeGateway;
  readonly resync: AdjudicationResync;
  readonly connect: () => InMemoryConnection;
  readonly join: (conn: InMemoryConnection, gameId: string, user: string) => void;
  readonly close: () => Promise<void>;
}

function createNode(
  redis: Redis,
  store: PostgresEventStore,
  adjudicationStore: PgAdjudicationStore,
  clock: { now: number },
): NodeHarness {
  const nodeId = `node-${randomUUID()}`;
  const redisPubSub = createRedisPubSub({ url: REDIS_URL!, nodeId });
  const pubsub = redisPubSub.pubsub;
  const authority = new GameAuthority(pubsub, () => clock.now, store, {
    adjudication: {
      rulesVersion: 'rocky-adjudication@1',
      clockPolicy: 'observed-release-v1',
      start: (p) => adjudicationStore.startAdjudication(p),
    },
  });
  const registry = new OwnershipRegistry({ redis, nodeId, leaseTtlSec: 30, renewalIntervalSec: 15 });
  const consumer = new OwnerCommandConsumer(authority, redis);
  const router = new RedisCommandRouter({ authority, registry, redis, nodeId, consumer, forwardTimeoutMs: 3000 });
  const gateway = new RealtimeGateway(authority, pubsub, new SimpleTokenVerifier(), () => clock.now, router);
  consumer.watchLocalSessions((id) => gateway.hasLocalSessions(id));
  const resync = new AdjudicationResync({ authority, router, ownership: registry, watched: gateway });

  const connect = (): InMemoryConnection => {
    const conn = new InMemoryConnection(`${nodeId}-${randomUUID()}`);
    gateway.handleConnection(conn);
    return conn;
  };

  const join = (conn: InMemoryConnection, gameId: string, user: string): void => {
    conn.deliver({ t: 'join', gameId, token: `token-${user}` });
  };

  const close = async (): Promise<void> => {
    await resync.stop();
    consumer.stop();
    registry.stopRenewal();
    await registry.releaseAll();
    await redisPubSub.close().catch(() => undefined);
  };

  return { nodeId, authority, registry, consumer, router, gateway, resync, connect, join, close };
}

async function seedGame(pool: Pool, initialFen?: string): Promise<{ gameId: string; white: string; black: string }> {
  await migrate(pool, migrationsDir());
  const white = randomUUID();
  const black = randomUUID();
  const gameId = randomUUID();
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8);
  await pool.query(
    `INSERT INTO users (id, handle, email, email_verified_at, created_at)
     VALUES ($1, $2, $3, NOW(), NOW()), ($4, $5, $6, NOW(), NOW())`,
    [white, `white_${suffix}`, `white_${suffix}@example.com`, black, `black_${suffix}`, `black_${suffix}@example.com`],
  );
  const created = Game.create({
    gameId,
    players: { white, black },
    timeControl: TC,
    rated: false,
    at: 1000,
    ...(initialFen ? { initialFen } : {}),
  });
  await pool.query(
    `INSERT INTO games (id, variant, rated, speed, white_id, black_id, started_at) VALUES ($1, 'standard', false, 'blitz', $2, $3, NOW())`,
    [gameId, white, black],
  );
  await pool.query(
    `INSERT INTO game_events (game_id, seq, type, event_version, payload) VALUES ($1, 0, 'GameCreated', 1, $2::jsonb)`,
    [gameId, JSON.stringify(created.events[0])],
  );
  return { gameId, white, black };
}

async function waitForCondition(desc: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timeout waiting for ${desc}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

stackTest('resync alone acquires ownership and broadcasts settled and released state for survivor replica with lost notice', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const nodeA = createNode(redis, store, adjudicationStore, clock);
    const nodeB = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId, white, black } = await seedGame(pool, FEN_MATE1);

      // Node A claims initial ownership
      const initialClaim = await nodeA.registry.claim(gameId);
      assert.equal(initialClaim.owned, true);

      // White plays move under adjudication through Node A
      assert.equal(await nodeA.authority.ensureLoaded(gameId), true);
      const admitted = await nodeA.router.route(gameId, white, { kind: 'move', uci: 'e7e4' });
      assert.deepEqual(admitted.events.map((e) => e.type), ['AdjudicationStarted']);
      assert.equal(nodeA.authority.getState(gameId).adjudication, 'proving');

      // Bob connects to survivor replica Node B and joins
      const bobConn = nodeB.connect();
      nodeB.join(bobConn, gameId, black);
      await waitForCondition('Bob joined on node B', () => bobConn.sent.some((m) => m.t === 'joined'));

      // Node B has a resident copy that is proving, but does NOT hold the lease
      assert.equal(nodeB.authority.has(gameId), true);
      assert.equal(nodeB.registry.holdsValidLease(gameId), false);
      assert.deepEqual(nodeB.authority.adjudicatingGames(), [gameId]);

      // Worker settles and releases in Postgres; publish no-op simulates accepted-but-lost notice
      const worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 0,
        now: () => clock.now,
        publish: async () => {},
      });
      clock.now = 2500;
      const pass = await worker.runPass();
      assert.equal(pass.settled, 1);
      assert.equal(pass.released, 1);

      // Old owner (Node A) dies completely
      await nodeA.close();
      await redis.del(ownerKey(gameId));

      // Prior to resync: Bob has received neither the move nor the release
      assert.equal(bobConn.sent.some((m) => m.t === 'move'), false);

      // Survivor Node B runs AdjudicationResync pass
      // On unpatched code: Node B skipped non-owned game (holdsValidLease was false), leaving Bob starved.
      // On corrected code: Node B routes through Redis router fallback, claims ownership, folds log, and broadcasts!
      const failed = await nodeB.resync.runPass();
      assert.equal(failed, 0);

      // Verify Node B acquired ownership and folded settled/released state
      assert.equal(nodeB.registry.holdsValidLease(gameId), true);
      assert.equal(nodeB.authority.getState(gameId).adjudication, undefined);
      assert.deepEqual(nodeB.authority.adjudicatingGames(), []);

      // Verify Bob received the broadcasted move and state frames
      await waitForCondition('Bob received move broadcast on node B', () => bobConn.sent.some((m) => m.t === 'move'));
      const moveMsg = bobConn.sent.find((m) => m.t === 'move');
      assert.ok(moveMsg !== undefined);
      if (moveMsg && moveMsg.t === 'move') {
        assert.equal(moveMsg.uci, 'e7e4');
      }
      assert.ok(bobConn.sent.some((m) => m.t === 'state'), 'Bob must also receive state broadcast');
    } finally {
      await nodeA.close();
      await nodeB.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('resync recovers pre-admission connected client on survivor replica after remote admission and lost notice', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const nodeA = createNode(redis, store, adjudicationStore, clock);
    const nodeB = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId, white, black } = await seedGame(pool, FEN_MATE1);

      // Node A claims initial ownership
      const initialClaim = await nodeA.registry.claim(gameId);
      assert.equal(initialClaim.owned, true);
      assert.equal(await nodeA.authority.ensureLoaded(gameId), true);

      // CRITICAL TIMING: Bob connects to survivor replica Node B and joins BEFORE admission
      const bobConn = nodeB.connect();
      nodeB.join(bobConn, gameId, black);
      await waitForCondition('Bob joined on node B before admission', () => bobConn.sent.some((m) => m.t === 'joined'));

      // Node B has a resident copy at sequence 0 (pre-admission) which is NOT proving
      assert.equal(nodeB.authority.has(gameId), true);
      assert.equal(nodeB.registry.holdsValidLease(gameId), false);
      assert.deepEqual(nodeB.authority.adjudicatingGames(), [], 'Node B authority copy predates admission and is not proving');

      // White plays move under adjudication through owner Node A
      const admitted = await nodeA.router.route(gameId, white, { kind: 'move', uci: 'e7e4' });
      assert.deepEqual(admitted.events.map((e) => e.type), ['AdjudicationStarted']);
      assert.equal(nodeA.authority.getState(gameId).adjudication, 'proving');

      // Verify real proving state delivery over Redis fanout to already-connected Bob on Node B
      await waitForCondition('Bob received proving state on node B', () =>
        bobConn.sent.some((m) => m.t === 'state' && m.state.adjudication === 'proving'),
      );
      // Gateway observed-state hint records the locally watched proving game
      assert.deepEqual(nodeB.gateway.watchedAdjudicatingGames(), [gameId]);
      // Authority cache on Node B still predates admission
      assert.deepEqual(nodeB.authority.adjudicatingGames(), []);

      // Worker settles and releases in Postgres; publish no-op simulates accepted-but-lost notice
      const worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 0,
        now: () => clock.now,
        publish: async () => {},
      });
      clock.now = 2500;
      const pass = await worker.runPass();
      assert.equal(pass.settled, 1);
      assert.equal(pass.released, 1);

      // Old owner (Node A) dies completely
      await nodeA.close();
      await redis.del(ownerKey(gameId));

      // Prior to resync: Bob has received neither the move nor the release
      assert.equal(bobConn.sent.some((m) => m.t === 'move'), false);

      // Survivor Node B runs AdjudicationResync pass
      // Without watched hint: nodeB.authority.adjudicatingGames() is empty, so resync scans 0 games and Bob is starved.
      // With watched hint: nodeB.resync detects locally watched proving game, routes through router, claims ownership, and emits broadcasts!
      const failed = await nodeB.resync.runPass();
      assert.equal(failed, 0);

      // Verify Node B acquired ownership and cleared adjudication state
      assert.equal(nodeB.registry.holdsValidLease(gameId), true);
      assert.equal(nodeB.authority.getState(gameId).adjudication, undefined);
      assert.deepEqual(nodeB.authority.adjudicatingGames(), []);
      assert.deepEqual(nodeB.gateway.watchedAdjudicatingGames(), []);

      // Verify Bob received the broadcasted move and final released state frames
      await waitForCondition('Bob received move broadcast on node B', () => bobConn.sent.some((m) => m.t === 'move'));
      const moveMsg = bobConn.sent.find((m) => m.t === 'move');
      assert.ok(moveMsg !== undefined);
      if (moveMsg && moveMsg.t === 'move') {
        assert.equal(moveMsg.uci, 'e7e4');
      }
      const finalStateMsg = bobConn.sent.filter((m) => m.t === 'state').at(-1);
      assert.ok(finalStateMsg !== undefined && finalStateMsg.t === 'state');
      if (finalStateMsg && finalStateMsg.t === 'state') {
        assert.equal(finalStateMsg.state.adjudication, undefined);
        assert.equal(finalStateMsg.state.ply, 1);
      }
    } finally {
      await nodeA.close();
      await nodeB.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('forwarded remote adjudication notice evicts unwatched ended game on owner before reply while preserving watched copy', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 3000 };
    const nodeA = createNode(redis, store, adjudicationStore, clock);
    const nodeB = createNode(redis, store, adjudicationStore, clock);

    try {
      // ── Scenario 1: Unwatched ended game loaded for forwarded adjudication notice must evict before reply ──
      const { gameId } = await seedGame(pool, FEN_MATE1);

      // Node B is the owner in Redis
      const bClaim = await nodeB.registry.claim(gameId);
      assert.equal(bClaim.owned, true);

      // Ensure Node B is genuinely UNLOADED in authority memory and has no local sessions
      assert.equal(nodeB.authority.has(gameId), false);
      assert.equal(nodeB.gateway.hasLocalSessions(gameId), false);

      // Adjudication started for legal mating move e7g7 in FEN_MATE1
      const operationId = randomUUID();
      await adjudicationStore.startAdjudication({
        gameId,
        command: { kind: 'move', uci: 'e7g7' },
        context: {
          operationId,
          color: 'w',
          at: 3000,
          rulesVersion: 'rocky-adjudication@1',
          clockPolicy: 'observed-release-v1',
        },
      });

      // Worker proves and settles the mating move, capturing canonical settlement notice
      const published: AdjudicationChange[] = [];
      const worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 0,
        now: () => clock.now,
        publish: async (change) => {
          published.push(change);
        },
      });
      clock.now = 3500;
      const pass = await worker.runPass();
      assert.equal(pass.settled, 1);
      assert.equal(published.length, 1);
      const settlementNotice = published[0]!;

      // Confirm game is genuinely ended in durable PostgreSQL log
      const events = await store.load(gameId);
      assert.ok(events.some((e) => e.event.type === 'GameEnded'), 'Mating move must end game in log');

      // Verify remote owner Node B is STILL unloaded immediately before the notice arrives
      assert.equal(nodeB.authority.has(gameId), false);
      assert.equal(nodeB.registry.holdsValidLease(gameId), true);

      // Node A sends forwarded adjudication notice to remote owner Node B
      const notifyUnwatched = routedAdjudicationChange({
        authority: nodeA.authority,
        router: nodeA.router,
        hasLocalSessions: () => false,
      });

      await notifyUnwatched(settlementNotice);

      // Verify Node B evicted the unwatched ended copy before replying to Node A
      assert.equal(
        nodeB.authority.has(gameId),
        false,
        'Remote owner must evict unwatched ended copy loaded only for forwarded adjudication notice',
      );

      // ── Scenario 2: Watched/preexisting owner copy must NOT be evicted ──
      const { gameId: watchedGameId, black: black2 } = await seedGame(pool, FEN_MATE1);

      // Node B claims ownership
      await nodeB.registry.claim(watchedGameId);

      // Client connects and joins on Node B (making it watched)
      const conn = nodeB.connect();
      nodeB.join(conn, watchedGameId, black2);
      await waitForCondition('Bob joined on node B', () => conn.sent.some((m) => m.t === 'joined'));

      assert.equal(nodeB.authority.has(watchedGameId), true);
      assert.equal(nodeB.gateway.hasLocalSessions(watchedGameId), true);

      // Start and settle move e7g7 in store
      const op2 = randomUUID();
      await adjudicationStore.startAdjudication({
        gameId: watchedGameId,
        command: { kind: 'move', uci: 'e7g7' },
        context: {
          operationId: op2,
          color: 'w',
          at: 3600,
          rulesVersion: 'rocky-adjudication@1',
          clockPolicy: 'observed-release-v1',
        },
      });

      published.length = 0;
      clock.now = 3700;
      await worker.runPass();
      const settlementNotice2 = published.find((p) => p.gameId === watchedGameId);
      assert.ok(settlementNotice2 !== undefined);

      const notifyWatched = routedAdjudicationChange({
        authority: nodeA.authority,
        router: nodeA.router,
        hasLocalSessions: () => false,
      });

      if (settlementNotice2) {
        await notifyWatched(settlementNotice2);
      }

      // Verify Node B preserved the watched resident copy
      assert.equal(
        nodeB.authority.has(watchedGameId),
        true,
        'Remote owner must preserve watched resident copy after forwarded notice',
      );

      conn.close();
    } finally {
      await nodeA.close();
      await nodeB.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('resync recovers silently admitted game after owner death and lost worker notice', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const nodeA = createNode(redis, store, adjudicationStore, clock);
    const nodeB = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId, black } = await seedGame(pool, FEN_MATE1);

      // Node A claims initial ownership
      const initialClaim = await nodeA.registry.claim(gameId);
      assert.equal(initialClaim.owned, true);
      assert.equal(await nodeA.authority.ensureLoaded(gameId), true);

      // CRITICAL TIMING: Bob connects to survivor replica Node B and joins BEFORE admission
      const bobConn = nodeB.connect();
      nodeB.join(bobConn, gameId, black);
      await waitForCondition('Bob joined on node B before admission', () => bobConn.sent.some((m) => m.t === 'joined'));

      // Node B has a resident copy at sequence 0 (pre-admission) which is NOT proving
      assert.equal(nodeB.authority.has(gameId), true);
      assert.equal(nodeB.registry.holdsValidLease(gameId), false);
      assert.deepEqual(nodeB.authority.adjudicatingGames(), [], 'Node B authority copy predates admission and is not proving');
      assert.equal(nodeB.gateway.hasLocalSessions(gameId), true);
      assert.equal(nodeB.gateway.localGameIds().has(gameId), true);

      // White's move is admitted directly to store (simulating Owner A committing AdjudicationStarted
      // to PostgreSQL but dying before publishing proving state to Redis)
      const operationId = randomUUID();
      await adjudicationStore.startAdjudication({
        gameId,
        command: { kind: 'move', uci: 'e7e4' },
        context: {
          operationId,
          color: 'w',
          at: 2000,
          rulesVersion: 'rocky-adjudication@1',
          clockPolicy: 'observed-release-v1',
        },
      });

      // Confirm Bob on Node B received ZERO proving state messages (silent admission)
      assert.equal(
        bobConn.sent.some((m) => m.t === 'state' && m.state.adjudication === 'proving'),
        false,
        'Proving state publication was lost; Bob must not have received proving state',
      );
      // Because proving state was never observed, gateway observed hint is EMPTY
      assert.deepEqual(nodeB.gateway.watchedAdjudicatingGames(), []);
      // Authority cache on Node B still predates admission
      assert.deepEqual(nodeB.authority.adjudicatingGames(), []);

      // Worker settles and releases in Postgres; publish no-op simulates accepted-but-lost notice
      const worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 0,
        now: () => clock.now,
        publish: async () => {},
      });
      clock.now = 2500;
      const pass = await worker.runPass();
      assert.equal(pass.settled, 1);
      assert.equal(pass.released, 1);

      // Old owner (Node A) dies completely
      await nodeA.close();
      await redis.del(ownerKey(gameId));

      // Prior to resync: Bob has received neither the move nor the release
      assert.equal(bobConn.sent.some((m) => m.t === 'move'), false);

      // Survivor Node B runs AdjudicationResync pass
      // On unpatched code (old 345): both authority.adjudicatingGames() and gateway.watchedAdjudicatingGames()
      // were empty, so resync routed 0 games and Bob remained permanently starved.
      // On corrected code: bounded fallback check of localGameIds() discovers the locally watched room,
      // routes adjudicationChanged, claims ownership, folds durable log, and broadcasts move and state!
      const failed = await nodeB.resync.runPass();
      assert.equal(failed, 0);

      // Verify Node B acquired ownership
      assert.equal(
        nodeB.registry.holdsValidLease(gameId),
        true,
        'Survivor replica must acquire ownership via fallback check of locally watched room',
      );
      assert.equal(nodeB.authority.getState(gameId).adjudication, undefined);
      assert.deepEqual(nodeB.authority.adjudicatingGames(), []);
      assert.deepEqual(nodeB.gateway.watchedAdjudicatingGames(), []);

      // Verify Bob received the broadcasted move and final released state frames
      await waitForCondition('Bob received move broadcast on node B', () => bobConn.sent.some((m) => m.t === 'move'));
      const moveMsg = bobConn.sent.find((m) => m.t === 'move');
      assert.ok(moveMsg !== undefined);
      if (moveMsg && moveMsg.t === 'move') {
        assert.equal(moveMsg.uci, 'e7e4');
      }
      const finalStateMsg = bobConn.sent.filter((m) => m.t === 'state').at(-1);
      assert.ok(finalStateMsg !== undefined && finalStateMsg.t === 'state');
      if (finalStateMsg && finalStateMsg.t === 'state') {
        assert.equal(finalStateMsg.state.adjudication, undefined);
        assert.equal(finalStateMsg.state.ply, 1);
      }
    } finally {
      await nodeA.close();
      await nodeB.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

async function createGenuineApplyResult(): Promise<ApplyResult> {
  const pubsub = new InMemoryPubSub();
  const eventLog = new InMemoryEventLog();
  const authority = new GameAuthority(pubsub, () => 1000, eventLog);
  const state = await authority.createGame({
    gameId: 'fixture-game',
    players: { white: 'w-fixture', black: 'b-fixture' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });
  return {
    events: [],
    broadcasts: [],
    state,
  };
}

test('routedExpiry abandons a cancelled hydration before routing without releasing a lease', async () => {
  const eventLog = new InMemoryEventLog();
  const seeder = new GameAuthority(new InMemoryPubSub(), () => 1000, eventLog);
  const gameId = 'abort-cancelled-hydration';
  await seeder.createGame({
    gameId,
    players: { white: 'w-abort', black: 'b-abort' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  const authority = new GameAuthority(new InMemoryPubSub(), () => 1000, eventLog);
  const routed: string[] = [];
  const router: CommandRouter = {
    route: async (id) => {
      routed.push(id);
      throw new Error('router must not run for a cancelled pre-route call');
    },
  };
  const released: string[] = [];
  const ownership = {
    holdsValidLease: () => false,
    release: async (id: string) => {
      released.push(id);
    },
  };

  const originalEnsureLoaded = authority.ensureLoaded.bind(authority);
  let hydrated!: () => void;
  const hydrationDone = new Promise<void>((resolve) => {
    hydrated = resolve;
  });
  let releaseHydration!: () => void;
  const hydrationBarrier = new Promise<void>((resolve) => {
    releaseHydration = resolve;
  });
  let loadCalls = 0;
  authority.ensureLoaded = async (id) => {
    loadCalls += 1;
    const loaded = await originalEnsureLoaded(id);
    if (loaded) {
      hydrated();
      await hydrationBarrier;
    }
    return loaded;
  };

  const controller = new AbortController();
  const reason = new Error('cancelled while hydrating');
  const expire = routedExpiry(
    { authority, router, ownership, hasLocalSessions: () => false },
    ADJUDICATION_ACTOR,
    { kind: 'adjudicationChanged' },
  );
  const pending = expire(gameId, controller.signal);
  await hydrationDone;
  controller.abort(reason);
  releaseHydration();

  await assert.rejects(pending, (error: unknown) => error === reason);
  assert.deepEqual(routed, [], 'a cancelled call must not route');
  assert.equal(authority.has(gameId), false, 'the copy loaded only for the cancelled call is evicted');
  assert.deepEqual(released, [], 'a pre-route cancellation must not release a lease');

  const loadsAfterCancellation = loadCalls;
  await assert.rejects(expire(gameId, controller.signal), (error: unknown) => error === reason);
  assert.equal(loadCalls, loadsAfterCancellation, 'an already-aborted signal is rejected before loading');
  assert.deepEqual(routed, []);
});

test('AdjudicationResync enforces fallbackBatchSize budget and fair round-robin across passes', async () => {
  const dummyApplyResult = await createGenuineApplyResult();
  const routed: string[] = [];
  const router: CommandRouter = {
    route: async (gameId) => {
      routed.push(gameId);
      return dummyApplyResult;
    },
  };
  let localGames = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'];
  const resync = new AdjudicationResync({
    authority: {
      adjudicatingGames: () => [],
      needsAdjudicationResync: async (_gameId, rev) => rev !== undefined,
    },
    router,
    watched: {
      localGameIds: () => localGames,
      observedRevisionFor: () => 0,
      sendStateToRoom: () => {},
    },
    fallbackBatchSize: 2,
  });

  // Pass 1: routes first 2 games
  await resync.runPass();
  assert.deepEqual(routed, ['g1', 'g2']);

  // Pass 2: routes next 2 games (no starvation in stable set)
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['g3', 'g4']);

  // Pass 3: routes next 2 games
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['g5', 'g6']);

  // Pass 4: wraps around to g1, g2
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['g1', 'g2']);

  // Pass 5: when all rooms leave, zero routes occur
  localGames = [];
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, []);

  // Pass 6: reintroducing rooms resumes recovery
  localGames = ['g7', 'g8'];
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['g7', 'g8']);
});

test('AdjudicationResync prioritizes fast candidates and avoids fallback duplication', async () => {
  const dummyApplyResult = await createGenuineApplyResult();
  const routed: string[] = [];
  const router: CommandRouter = {
    route: async (gameId) => {
      routed.push(gameId);
      return dummyApplyResult;
    },
  };
  const fastCandidates = ['g2'];
  const localGames = ['g1', 'g2', 'g3'];
  const resync = new AdjudicationResync({
    authority: {
      adjudicatingGames: () => [],
      needsAdjudicationResync: async (_gameId, rev) => rev !== undefined,
    },
    router,
    watched: {
      watchedAdjudicatingGames: () => fastCandidates,
      localGameIds: () => localGames,
      observedRevisionFor: () => 0,
      sendStateToRoom: () => {},
    },
    fallbackBatchSize: 1,
  });

  // Pass 1: fast candidate g2 + fallback from cursor 0 (adds g1; inspected 1)
  await resync.runPass();
  assert.deepEqual(routed, ['g2', 'g1']);

  // Pass 2: fast candidate g2 + fallback from cursor 1 (inspects g2, already present, adds g3; inspected 2)
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['g2', 'g3']);
});

test('AdjudicationResync validates constructor parameters', async () => {
  const dummyApplyResult = await createGenuineApplyResult();
  const router: CommandRouter = {
    route: async () => dummyApplyResult,
  };
  assert.throws(
    () => new AdjudicationResync({
      authority: { adjudicatingGames: () => [], needsAdjudicationResync: async () => false },
      router,
      fallbackBatchSize: 0,
    }),
    RangeError,
  );
  assert.throws(
    () => new AdjudicationResync({
      authority: { adjudicatingGames: () => [], needsAdjudicationResync: async () => false },
      router,
      fallbackBatchSize: -1,
    }),
    RangeError,
  );
  assert.throws(
    () => new AdjudicationResync({
      authority: { adjudicatingGames: () => [], needsAdjudicationResync: async () => false },
      router,
      intervalMs: 0,
    }),
    RangeError,
  );
  assert.throws(
    () => new AdjudicationResync({
      authority: { adjudicatingGames: () => [], needsAdjudicationResync: async () => false },
      router,
      fastBatchSize: 0,
    }),
    RangeError,
  );
  assert.throws(
    () => new AdjudicationResync({
      authority: { adjudicatingGames: () => [], needsAdjudicationResync: async () => false },
      router,
      fastWaitMs: 0,
    }),
    RangeError,
  );
});

test('AdjudicationResync guarantees liveness for retained rooms under bounded churn counterexample', async () => {
  const dummyApplyResult = await createGenuineApplyResult();
  const allRouted: string[][] = [];
  const router: CommandRouter = {
    route: async (gameId) => {
      allRouted.at(-1)?.push(gameId);
      return dummyApplyResult;
    },
  };

  const groupA = Array.from({ length: 8 }, (_, i) => `a${i}`);
  const groupB = Array.from({ length: 8 }, (_, i) => `b${i}`);
  const groupZ = Array.from({ length: 8 }, (_, i) => `z${i}`);
  const groupZZ = Array.from({ length: 8 }, (_, i) => `zz${i}`);

  let currentRooms: string[] = [];
  const resync = new AdjudicationResync({
    authority: {
      adjudicatingGames: () => [],
      needsAdjudicationResync: async (_gameId, rev) => rev !== undefined,
    },
    router,
    watched: {
      localGameIds: () => currentRooms,
      observedRevisionFor: () => 0,
      sendStateToRoom: () => {},
    },
    fallbackBatchSize: 8,
  });

  // Cycle pattern across passes: [A + B + Z], [A + B + Z], [B + Z + ZZ]
  // Z is permanently watched (retained across all passes)
  const pattern = [
    [...groupA, ...groupB, ...groupZ],
    [...groupA, ...groupB, ...groupZ],
    [...groupB, ...groupZ, ...groupZZ],
  ];

  // Execute 4 cycles (12 passes total)
  for (let pass = 0; pass < 12; pass++) {
    currentRooms = pattern[pass % pattern.length]!;
    allRouted.push([]);
    await resync.runPass();
  }

  // 1. Initial waiting-survivor check: Pass 3 (index 2) must route waiting retained group Z
  assert.deepEqual(allRouted[2], groupZ, 'Pass 3 must route waiting retained group Z');

  // 2. Per-pass bounds, distinctness, and containment within currently watched rooms
  for (let p = 0; p < allRouted.length; p++) {
    const passRouted = allRouted[p]!;
    assert.ok(passRouted.length <= 8, `Pass ${p + 1} routed count ${passRouted.length} must be <= budget 8`);
    assert.equal(new Set(passRouted).size, passRouted.length, `Pass ${p + 1} must not contain duplicate routes`);
    const watchedSet = new Set(pattern[p % pattern.length]!);
    for (const id of passRouted) {
      assert.ok(watchedSet.has(id), `Pass ${p + 1} routed ${id} which is not currently watched`);
    }
  }

  // 3. Every retained Z ID must be present in the routed union for each successive 3-pass cycle (four cycles)
  for (let cycle = 0; cycle < 4; cycle++) {
    const cycleRouted = new Set(allRouted.slice(cycle * 3, cycle * 3 + 3).flat());
    for (const zId of groupZ) {
      assert.ok(
        cycleRouted.has(zId),
        `Cycle ${cycle + 1} (passes ${cycle * 3 + 1}..${cycle * 3 + 3}) must route retained room ${zId}`,
      );
    }
  }
});

test('AdjudicationResync bounds and rotates fast candidates while preserving due ordering and dedup', async () => {
  const dummyApplyResult = await createGenuineApplyResult();
  const routed: string[] = [];
  const router: CommandRouter = {
    route: async (gameId) => {
      routed.push(gameId);
      return dummyApplyResult;
    },
  };
  let fastCandidates = ['f1', 'f2', 'f3', 'f4', 'f5'];
  let localGames = ['f1', 'f2', 'f3', 'f4', 'f5', 'w1', 'w2'];
  const resync = new AdjudicationResync({
    authority: {
      adjudicatingGames: () => fastCandidates,
      needsAdjudicationResync: async (_gameId, rev) => rev !== undefined,
    },
    router,
    watched: {
      localGameIds: () => localGames,
      observedRevisionFor: () => 0,
      sendStateToRoom: () => {},
    },
    fastBatchSize: 2,
    fallbackBatchSize: 1,
  });

  // Pass 1: fast bounded to 2 (f1, f2) in due order before fallback w1; fast members deduplicated from fallback
  await resync.runPass();
  assert.deepEqual(routed, ['f1', 'f2', 'w1']);

  // Pass 2: fast rotates fairly to f3, f4 before fallback w2
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['f3', 'f4', 'w2']);

  // Pass 3: dynamic churn (f2 leaves, f6 arrives behind waiting survivor f5) and fallback wraps to w1
  fastCandidates = ['f1', 'f3', 'f4', 'f5', 'f6'];
  localGames = ['f1', 'f3', 'f4', 'f5', 'f6', 'w1', 'w2'];
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['f5', 'f1', 'w1']);

  // Pass 4: remaining waiting fast candidates f3, f4 then new arrival f6 after rotation
  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['f3', 'f4', 'w2']);

  routed.length = 0;
  await resync.runPass();
  assert.deepEqual(routed, ['f6', 'f5', 'w1']);
});

test('AdjudicationResync enforces independent per-lane caps under uncancellable full fast lane', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const dummyApplyResult = await createGenuineApplyResult();
    const deferred = new Map<string, { resolve: (v: ApplyResult) => void; reject: (err: Error) => void }>();
    const routedCounts = new Map<string, number>();
    const delivered: string[] = [];
    const passRouted: string[][] = [];
    let failureIncrements = 0;

    const pumpMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await yieldToLoop();
    };

    const router: CommandRouter = {
      route: (gameId) => {
        routedCounts.set(gameId, (routedCounts.get(gameId) ?? 0) + 1);
        passRouted.at(-1)?.push(gameId);
        if (gameId === 'stuck1' || gameId === 'stuck2') {
          return new Promise<ApplyResult>((resolve, reject) => {
            deferred.set(gameId, { resolve, reject });
          });
        }
        return Promise.resolve(dummyApplyResult);
      },
    };

    let fastCandidates = ['stuck1', 'stuck2', 'fast3', 'fast4'];
    const localGames = ['stuck1', 'stuck2', 'fast3', 'fast4', 'w1', 'w2', 'w3', 'w4'];
    const resync = new AdjudicationResync({
      authority: {
        adjudicatingGames: () => fastCandidates,
        needsAdjudicationResync: async (_gameId, rev) => rev !== undefined,
      },
      router,
      watched: {
        localGameIds: () => localGames,
        observedRevisionFor: () => 0,
        sendStateToRoom: (gameId) => {
          delivered.push(gameId);
        },
      },
      fastBatchSize: 2,
      fastWaitMs: 20,
      fallbackBatchSize: 2,
      failuresCounter: {
        inc: (n = 1) => {
          failureIncrements += n;
        },
      },
    });

    // Pass 1: stuck1 and stuck2 fill the fast lane (cap 2); fallback w1, w2 still complete before pass deadline
    passRouted.push([]);
    let pass1Done = false;
    const pass1Promise = resync.runPass().then((failed) => {
      pass1Done = true;
      return failed;
    });
    await pumpMicrotasks();
    assert.deepEqual(delivered, ['w1', 'w2']);
    assert.equal(pass1Done, false, 'Pass 1 waits until fastWaitMs deadline while fast lane is hung');
    t.mock.timers.tick(20);
    assert.equal(await pass1Promise, 0);
    assert.deepEqual(passRouted[0], ['stuck1', 'stuck2', 'w1', 'w2']);

    // Pass 2: fast lane is full with 2 unresolved calls -> fast pauses (fast3/fast4 NOT started),
    // while independent fallback lane routes and completes w3, w4 with zero timer wait.
    delivered.length = 0;
    passRouted.push([]);
    const failed2 = await resync.runPass();
    assert.equal(failed2, 0);
    assert.deepEqual(passRouted[1], ['w3', 'w4']);
    assert.deepEqual(delivered, ['w3', 'w4']);
    assert.equal(routedCounts.get('fast3') ?? 0, 0, 'full fast lane must not accumulate unresolved calls');
    assert.equal(routedCounts.get('fast4') ?? 0, 0);

    // Pass 3: stuck1 drops from fastCandidates while still unresolved -> fallback skips it (per-game dedup)
    // and advances to w1, w2; fast lane remains paused at 2 unresolved calls (stuck1 + stuck2).
    fastCandidates = ['stuck2', 'fast3', 'fast4'];
    delivered.length = 0;
    passRouted.push([]);
    const failed3 = await resync.runPass();
    assert.equal(failed3, 0);
    assert.deepEqual(passRouted[2], ['w1', 'w2']);
    assert.deepEqual(delivered, ['w1', 'w2']);
    assert.equal(routedCounts.get('stuck1'), 1);
    assert.equal(routedCounts.get('stuck2'), 1);

    // Settle stuck1 (frees 1 fast slot) and reject stuck2 (frees the second fast slot)
    delivered.length = 0;
    deferred.get('stuck1')!.resolve(dummyApplyResult);
    deferred.get('stuck2')!.reject(new Error('remote owner timed out'));
    await pumpMicrotasks();
    assert.deepEqual(delivered, ['stuck1']);
    assert.equal(failureIncrements, 1);

    // Pass 4: freed fast slots admit waiting fast3, fast4 in due order while fallback advances w3, w4
    delivered.length = 0;
    passRouted.push([]);
    const failed4 = await resync.runPass();
    assert.equal(failed4, 0);
    assert.deepEqual(passRouted[3], ['fast3', 'fast4', 'w3', 'w4']);
    assert.deepEqual(delivered, ['fast3', 'fast4', 'w3', 'w4']);
  } finally {
    t.mock.timers.reset();
  }
});

test('AdjudicationResync bounds hung fallback lane at pass deadline without stalling fast lane or stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const dummyApplyResult = await createGenuineApplyResult();
    const routedCounts = new Map<string, number>();
    const delivered: string[] = [];
    const passRouted: string[][] = [];
    let resolveFallbackPreflight: ((v: boolean) => void) | undefined;
    let resolveFallbackRoute: ((v: ApplyResult) => void) | undefined;

    const pumpMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await yieldToLoop();
    };

    const resync = new AdjudicationResync({
      authority: {
        adjudicatingGames: () => ['f1', 'f2', 'f3', 'f4'],
        needsAdjudicationResync: (gameId) => {
          if (gameId === 'w1') {
            return new Promise<boolean>((resolve) => {
              resolveFallbackPreflight = resolve;
            });
          }
          return Promise.resolve(true);
        },
      },
      router: {
        route: (gameId) => {
          routedCounts.set(gameId, (routedCounts.get(gameId) ?? 0) + 1);
          passRouted.at(-1)?.push(gameId);
          if (gameId === 'w2') {
            return new Promise<ApplyResult>((resolve) => {
              resolveFallbackRoute = resolve;
            });
          }
          return Promise.resolve(dummyApplyResult);
        },
      },
      watched: {
        localGameIds: () => ['f1', 'f2', 'f3', 'f4', 'w1', 'w2', 'w3', 'w4'],
        observedRevisionFor: () => 0,
        sendStateToRoom: (gameId) => {
          delivered.push(gameId);
        },
      },
      fastBatchSize: 2,
      fastWaitMs: 25,
      stopWaitMs: 25,
      fallbackBatchSize: 2,
    });

    // Pass 1: f1, f2 finish immediately; w1 hangs in preflight and w2 hangs in route.
    // Pass 1 resolves cleanly at the 25ms pass deadline instead of hanging on unbounded Promise.all.
    passRouted.push([]);
    let pass1Done = false;
    const pass1Promise = resync.runPass().then((failed) => {
      pass1Done = true;
      return failed;
    });
    await pumpMicrotasks();
    assert.deepEqual(delivered, ['f1', 'f2']);
    assert.equal(pass1Done, false, 'Pass 1 respects pass deadline when fallback is hung');
    t.mock.timers.tick(25);
    assert.equal(await pass1Promise, 0);
    assert.deepEqual(passRouted[0], ['f1', 'f2', 'w2']);

    // Pass 2: fallback lane is full (w1 + w2 unresolved) -> w3, w4 are NOT started,
    // while fast lane rotates and completes f3, f4 immediately without waiting.
    delivered.length = 0;
    passRouted.push([]);
    const failed2 = await resync.runPass();
    assert.equal(failed2, 0);
    assert.deepEqual(passRouted[1], ['f3', 'f4']);
    assert.deepEqual(delivered, ['f3', 'f4']);
    assert.equal(routedCounts.get('w3') ?? 0, 0, 'full fallback lane must not accumulate calls');
    assert.equal(routedCounts.get('w4') ?? 0, 0);

    // Stop is bounded by stopWaitMs while w1/w2 remain hung (no router cancellation exists); late settlements do not emit
    delivered.length = 0;
    const stopPromise = resync.stop();
    await pumpMicrotasks();
    t.mock.timers.tick(25);
    await stopPromise;
    resolveFallbackPreflight?.(true);
    resolveFallbackRoute?.(dummyApplyResult);
    await pumpMicrotasks();
    assert.deepEqual(delivered, [], 'post-stop settlements must not emit state');
    assert.equal(routedCounts.get('w1') ?? 0, 0, 'post-stop preflight must not invoke router.route');
  } finally {
    t.mock.timers.reset();
  }
});

test('AdjudicationResync fences detached emissions across stop/start and advances scheduled passes under fake time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const dummyApplyResult = await createGenuineApplyResult();
    const deferred = new Map<string, Array<{ resolve: (v: ApplyResult) => void; reject: (err: Error) => void }>>();
    const routedCounts = new Map<string, number>();
    const delivered: string[] = [];
    let failureIncrements = 0;
    let hangStuck = true;

    const pumpMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await yieldToLoop();
    };

    const resync = new AdjudicationResync({
      authority: {
        adjudicatingGames: () => ['stuck'],
        needsAdjudicationResync: async (_gameId, rev) => rev !== undefined,
      },
      router: {
        route: (gameId) => {
          routedCounts.set(gameId, (routedCounts.get(gameId) ?? 0) + 1);
          if (gameId === 'stuck' && hangStuck) {
            return new Promise<ApplyResult>((resolve, reject) => {
              const list = deferred.get(gameId) ?? [];
              list.push({ resolve, reject });
              deferred.set(gameId, list);
            });
          }
          return Promise.resolve(dummyApplyResult);
        },
      },
      watched: {
        localGameIds: () => ['stuck', 'w1', 'w2', 'w3', 'w4'],
        observedRevisionFor: () => 0,
        sendStateToRoom: (gameId) => {
          delivered.push(gameId);
        },
      },
      intervalMs: 15,
      fastBatchSize: 1,
      fastWaitMs: 15,
      stopWaitMs: 15,
      fallbackBatchSize: 2,
      failuresCounter: {
        inc: (n = 1) => {
          failureIncrements += n;
        },
      },
    });

    // Epoch 1: start, tick intervalMs -> Pass 1 launches stuck + w1, w2
    resync.start();
    t.mock.timers.tick(15);
    await pumpMicrotasks();
    assert.deepEqual(delivered, ['w1', 'w2']);
    assert.equal(routedCounts.get('stuck'), 1);

    // Stop before fastWaitMs expires: wakes the pass wait, then drains hung stuck only until stopWaitMs
    let stopResolved = false;
    const stopPromise = resync.stop().then(() => {
      stopResolved = true;
    });
    await pumpMicrotasks();
    assert.equal(stopResolved, false, 'stop() awaits in-flight route until drained or stopWaitMs');
    t.mock.timers.tick(15);
    await stopPromise;
    assert.equal(stopResolved, true);

    // Restart while epoch 1 stuck route is STILL unresolved:
    // Epoch 3 pass runs w3, w4 without duplicating stuck or overflowing fast capacity
    delivered.length = 0;
    resync.start();
    t.mock.timers.tick(15);
    await pumpMicrotasks();
    assert.deepEqual(delivered, ['w3', 'w4']);
    assert.equal(routedCounts.get('stuck'), 1, 'unresolved pre-restart stuck must remain deduplicated');

    // Now the stale pre-restart stuck promise settles -> MUST NOT emit late state into the restarted lifecycle
    delivered.length = 0;
    deferred.get('stuck')![0]!.resolve(dummyApplyResult);
    await pumpMicrotasks();
    assert.deepEqual(delivered, [], 'stale pre-restart route must not emit late state after stop/start');

    // Next scheduled pass (wait 15ms interval): stuck is now free and healthy, so it routes and emits in active lifecycle
    hangStuck = false;
    t.mock.timers.tick(15);
    await pumpMicrotasks();
    assert.equal(routedCounts.get('stuck'), 2);
    assert.deepEqual(delivered, ['stuck', 'w1', 'w2']);

    // Stop again and verify a rejected post-stop route neither increments failures nor emits state
    hangStuck = true;
    t.mock.timers.tick(15);
    await pumpMicrotasks();
    const finalStop = resync.stop();
    await pumpMicrotasks();
    t.mock.timers.tick(15);
    await finalStop;
    delivered.length = 0;
    deferred.get('stuck')!.at(-1)!.reject(new Error('late error after stop'));
    await pumpMicrotasks();
    assert.deepEqual(delivered, []);
    assert.equal(failureIncrements, 0, 'post-stop rejection must be fenced');
  } finally {
    t.mock.timers.reset();
  }
});

test('AdjudicationResync stop drains already dispatched route-owned publication, starts no new work, and restarts safely', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const applyResult = await createGenuineApplyResult();
    const pumpMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await yieldToLoop();
    };
    // Representative route-owned side effect: publication into a backend that is closed once stop() returns.
    let backendClosed = false;
    let holdRoutes = false;
    const releases: Array<() => void> = [];
    const published: string[] = [];
    const violations: string[] = [];
    let routeCalls = 0;
    const delivered: string[] = [];
    const router: CommandRouter = {
      route: (gameId) => {
        routeCalls += 1;
        const publish = (): ApplyResult => {
          if (backendClosed) violations.push(gameId);
          else published.push(gameId);
          return applyResult;
        };
        if (!holdRoutes) return Promise.resolve(publish());
        return new Promise<ApplyResult>((resolve) => {
          releases.push(() => resolve(publish()));
        });
      },
    };
    const resync = new AdjudicationResync({
      authority: { adjudicatingGames: () => ['g1'], needsAdjudicationResync: async () => true },
      router,
      watched: {
        localGameIds: () => ['g1'],
        observedRevisionFor: () => 0,
        sendStateToRoom: (gameId) => {
          delivered.push(gameId);
        },
      },
      intervalMs: 10,
      fastWaitMs: 50,
      stopWaitMs: 1_000,
    });

    // Manual pass before the initial start() remains permitted.
    assert.equal(await resync.runPass(), 0);
    assert.equal(routeCalls, 1);

    // Scheduler dispatches a route that holds a publication; stop() must wait for it.
    holdRoutes = true;
    resync.start();
    t.mock.timers.tick(10);
    await pumpMicrotasks();
    assert.equal(routeCalls, 2);
    let stopResolved = false;
    const stopPromise = resync.stop().then(() => {
      stopResolved = true;
    });
    await pumpMicrotasks();
    assert.equal(stopResolved, false, 'stop() must not return before the dispatched route settles');
    assert.deepEqual(violations, []);

    releases.shift()!();
    await stopPromise;
    backendClosed = true;
    assert.deepEqual(published, ['g1', 'g1'], 'in-flight publication completed before stop returned');
    assert.deepEqual(violations, []);
    assert.deepEqual(delivered, ['g1'], 'only the pre-stop manual pass emitted local state');

    // After stop: neither manual passes nor timers start new work.
    assert.equal(await resync.runPass(), 0);
    t.mock.timers.tick(100);
    await pumpMicrotasks();
    assert.equal(routeCalls, 2);
    assert.deepEqual(violations, []);

    // Safe restart resumes scheduling against a reopened backend.
    backendClosed = false;
    holdRoutes = false;
    resync.start();
    t.mock.timers.tick(10);
    await pumpMicrotasks();
    assert.equal(routeCalls, 3);
    assert.deepEqual(published, ['g1', 'g1', 'g1']);
    await resync.stop();
  } finally {
    t.mock.timers.reset();
  }
});

test('AdjudicationResync coalesces repeated stops, queues restart behind unresolved stop, and cancels queued restart on newer stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const applyResult = await createGenuineApplyResult();
    const pumpMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await yieldToLoop();
    };
    const releases: Array<() => void> = [];
    let routeCalls = 0;
    const router: CommandRouter = {
      route: () => {
        routeCalls += 1;
        return new Promise<ApplyResult>((resolve) => {
          releases.push(() => resolve(applyResult));
        });
      },
    };
    const resync = new AdjudicationResync({
      authority: { adjudicatingGames: () => ['g1'], needsAdjudicationResync: async () => true },
      router,
      watched: {
        localGameIds: () => ['g1'],
        observedRevisionFor: () => 0,
        sendStateToRoom: () => {},
      },
      intervalMs: 10,
      fastWaitMs: 50,
      stopWaitMs: 1_000,
    });

    // Pass 1 dispatches route #1 and stays pending.
    resync.start();
    t.mock.timers.tick(10);
    await pumpMicrotasks();
    assert.equal(routeCalls, 1);

    // start() during an unresolved stop() must NOT reopen routing or grow in-flight work.
    const stop1 = resync.stop();
    resync.start();
    assert.equal(await resync.runPass(), 0);
    t.mock.timers.tick(50);
    await pumpMicrotasks();
    assert.equal(routeCalls, 1, 'queued start must not open routing while stop() is draining');

    // A newer stop() coalesces onto the same stop promise and cancels the queued restart.
    const stop2 = resync.stop();
    assert.equal(stop2, stop1, 'repeated stop() calls must coalesce onto the same promise');
    releases.shift()!();
    await stop1;
    await stop2;

    assert.equal(await resync.runPass(), 0);
    t.mock.timers.tick(50);
    await pumpMicrotasks();
    assert.equal(routeCalls, 1, 'newer stop() must cancel the queued restart');

    // Start again, dispatch route #2, then queue restart behind stop() without cancelling it.
    resync.start();
    t.mock.timers.tick(10);
    await pumpMicrotasks();
    assert.equal(routeCalls, 2);

    const stop3 = resync.stop();
    const stop4 = resync.stop();
    assert.equal(stop4, stop3);
    resync.start();
    assert.equal(await resync.runPass(), 0);
    t.mock.timers.tick(50);
    await pumpMicrotasks();
    assert.equal(routeCalls, 2, 'restart remains blocked until active drain settles');

    // Once active drain settles, queued restart opens routing and schedules passes again.
    releases.shift()!();
    await stop3;
    t.mock.timers.tick(10);
    await pumpMicrotasks();
    assert.equal(routeCalls, 3, 'queued restart must resume scheduling after stop() completes');

    const stop5 = resync.stop();
    releases.shift()!();
    await stop5;
  } finally {
    t.mock.timers.reset();
  }
});

test('AdjudicationResync stop drains actual LocalCommandRouter authority publication within durableReadTimeoutMs bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pumpMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await yieldToLoop();
    };
    const gameId = 'local-router-drain-bound';
    const baseLog = new InMemoryEventLog();
    let holdLoadSince = false;
    const releaseLoads: Array<() => void> = [];
    const wrappedLog: EventLog = {
      append: (id, expectedSeq, events, signal) => baseLog.append(id, expectedSeq, events, signal),
      load: (id, signal) => baseLog.load(id, signal),
      exists: (id, signal) => baseLog.exists(id, signal),
      head: (id, signal) => baseLog.head(id, signal),
      heads: (ids, signal) => baseLog.heads(ids, signal),
      loadSince: async (id, afterSeq, signal) => {
        if (holdLoadSince) {
          await new Promise<void>((resolve) => {
            releaseLoads.push(resolve);
          });
        }
        return baseLog.loadSince(id, afterSeq, signal);
      },
    };

    const basePubSub = new InMemoryPubSub();
    let pubsubClosed = false;
    const published: string[] = [];
    const violations: string[] = [];
    const pubsub: PubSub = {
      publish: (channel, msg) => {
        if (pubsubClosed) violations.push(msg.t);
        else published.push(msg.t);
        basePubSub.publish(channel, msg);
      },
      subscribe: (channel, listener) => basePubSub.subscribe(channel, listener),
    };

    const authority = new GameAuthority(pubsub, () => 1_000, wrappedLog, {
      durableReadTimeoutMs: 30,
    });
    await authority.createGame({
      gameId,
      players: { white: 'w-bound', black: 'b-bound' },
      timeControl: TC,
      rated: false,
      at: 1_000,
    });

    // Append a durable move behind the authority's back (simulating worker commit before notice).
    const seeded = Game.fromEvents((await baseLog.load(gameId)).map((entry) => entry.event));
    const moved1 = seeded.playMove('e2e4', 1_100);
    await baseLog.append(gameId, 0, moved1.events);

    const router = new LocalCommandRouter(authority);
    const delivered: string[] = [];
    const resync = new AdjudicationResync({
      authority,
      router,
      watched: {
        localGameIds: () => [gameId],
        observedRevisionFor: () => 0,
        watchedAdjudicatingGames: () => [gameId],
        sendStateToRoom: (id) => {
          delivered.push(id);
        },
      },
      intervalMs: 10,
      fastWaitMs: 100,
      stopWaitMs: 100,
    });

    const assertNoPublished = (items: readonly string[], message?: string): void => {
      assert.deepEqual(items, [], message);
    };

    // Part 1: actual LocalCommandRouter -> GameAuthority publication completes within stopWaitMs before stop() returns.
    holdLoadSince = true;
    published.length = 0;
    resync.start();
    t.mock.timers.tick(10);
    await pumpMicrotasks();
    assertNoPublished(published, 'authority publication waits on deferred durable suffix read');

    let stop1Done = false;
    const stop1 = resync.stop().then(() => {
      stop1Done = true;
    });
    await pumpMicrotasks();
    assert.equal(stop1Done, false, 'stop() must await actual router/authority publication');

    releaseLoads.shift()!();
    await stop1;
    pubsubClosed = true;
    assert.equal(published.includes('move'), true, 'authority published move broadcast before stop() returned');
    assert.equal(published.includes('state'), true, 'authority published state broadcast before stop() returned');
    assert.deepEqual(violations, []);
    assert.deepEqual(delivered, [], 'supplemental local room update is fenced after stop()');

    // Part 2: when durable read stalls, GameAuthority.durableReadTimeoutMs (30ms < stopWaitMs 100ms)
    // aborts and drains stop() cleanly with zero post-stop authority publication even after late read release.
    const moved2 = moved1.game.playMove('e7e5', 1_200);
    await baseLog.append(gameId, 1, moved2.events);
    pubsubClosed = false;
    published.length = 0;
    holdLoadSince = true;

    resync.start();
    t.mock.timers.tick(10);
    await pumpMicrotasks();

    let stop2Done = false;
    const stop2 = resync.stop().then(() => {
      stop2Done = true;
    });
    await pumpMicrotasks();
    assert.equal(stop2Done, false);

    // Trigger durableReadTimeoutMs (30ms) before stopWaitMs (100ms).
    t.mock.timers.tick(30);
    await stop2;
    assert.equal(stop2Done, true, 'durableReadTimeoutMs bounds LocalCommandRouter drain inside stopWaitMs');
    pubsubClosed = true;

    // Late read release after abort must not publish anything to the closed pubsub.
    releaseLoads.shift()!();
    await pumpMicrotasks();
    assertNoPublished(published);
    assert.deepEqual(violations, []);
  } finally {
    t.mock.timers.reset();
  }
});

test('AdjudicationResync drains a fast route that calls stop() synchronously during dispatch without launching remaining candidates or installing pass wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const applyResult = await createGenuineApplyResult();
    const pumpMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await yieldToLoop();
    };
    const routed: string[] = [];
    const delivered: string[] = [];
    let holdFirst = true;
    let releaseFirst: (() => void) | undefined;
    let stopDone = false;
    let stopPromise: Promise<void> | undefined;
    const resync = new AdjudicationResync({
      authority: { adjudicatingGames: () => ['g1', 'g2'], needsAdjudicationResync: async () => true },
      router: {
        route: (gameId) => {
          routed.push(gameId);
          if (holdFirst && gameId === 'g1') {
            holdFirst = false;
            stopPromise = resync.stop().then(() => {
              stopDone = true;
            });
            return new Promise<ApplyResult>((resolve) => {
              releaseFirst = () => resolve(applyResult);
            });
          }
          return Promise.resolve(applyResult);
        },
      },
      watched: {
        localGameIds: () => ['g1', 'g2', 'w1'],
        observedRevisionFor: () => 0,
        sendStateToRoom: (gameId) => {
          delivered.push(gameId);
        },
      },
      fastBatchSize: 2,
      fallbackBatchSize: 1,
      fastWaitMs: 50,
      stopWaitMs: 1_000,
    });

    let passDone = false;
    const passPromise = resync.runPass().then((failed) => {
      passDone = true;
      return failed;
    });
    await pumpMicrotasks();

    assert.deepEqual(routed, ['g1'], 'remaining fast and fallback candidates must not dispatch after in-call stop()');
    assert.equal(passDone, true, 'pass must not install a fastWaitMs timer after stop() invalidated it');
    assert.equal(await passPromise, 0);
    assert.ok(stopPromise !== undefined);
    assert.equal(stopDone, false, 'stop() must capture and await the already-registered g1 route');

    releaseFirst!();
    await stopPromise;
    assert.equal(stopDone, true);
    assert.deepEqual(delivered, [], 'post-stop route settlement must not emit supplemental room state');

    // Restarting recovers full lane capacity once the drained route cleaned up.
    routed.length = 0;
    resync.start();
    assert.equal(await resync.runPass(), 0);
    assert.deepEqual(routed, ['g1', 'g2', 'w1']);
    await resync.stop();
  } finally {
    t.mock.timers.reset();
  }
});

test('AdjudicationResync counts route rejections as failures even when injected error reporters throw', async () => {
  const applyResult = await createGenuineApplyResult();
  let shouldReject = true;
  const throwingLogger: NonNullable<ConstructorParameters<typeof AdjudicationResync>[0]['logger']> = {
    debug: () => {},
    info: () => {},
    warn: () => {
      throw new Error('logger sink failed');
    },
    error: () => {},
    child: () => throwingLogger,
  };
  const resync = new AdjudicationResync({
    authority: { adjudicatingGames: () => ['g1'], needsAdjudicationResync: async () => false },
    router: {
      route: () => {
        if (shouldReject) {
          shouldReject = false;
          return Promise.reject(new Error('terminal route failure'));
        }
        return Promise.resolve(applyResult);
      },
    },
    failuresCounter: {
      inc: () => {
        throw new Error('metrics sink failed');
      },
    },
    logger: throwingLogger,
    fastBatchSize: 1,
    fastWaitMs: 50,
  });

  assert.equal(await resync.runPass(), 1, 'terminal route failure must still be counted when reporters throw');
  assert.equal(await resync.runPass(), 0, 'failed slot must be released for the following pass');
  await resync.stop();
});

stackTest('resync delivers authoritative state to local client when remote owner is cold and notices are lost', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const nodeB = createNode(redis, store, adjudicationStore, clock);
    const nodeC = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId, black } = await seedGame(pool, FEN_MATE1);

      // Node C is the current valid owner in Redis
      const cClaim = await nodeC.registry.claim(gameId);
      assert.equal(cClaim.owned, true);
      assert.equal(nodeC.registry.holdsValidLease(gameId), true);
      // Ensure Node C's authority is genuinely cold in memory
      assert.equal(nodeC.authority.has(gameId), false);

      // Client Bob connects to replica Node B and joins
      const bobConn = nodeB.connect();
      nodeB.join(bobConn, gameId, black);
      await waitForCondition('Bob joined on node B', () => bobConn.sent.some((m) => m.t === 'joined'));

      // Node B does NOT own the lease and is watched stale at sequence 0
      assert.equal(nodeB.registry.holdsValidLease(gameId), false);
      assert.equal(nodeB.gateway.hasLocalSessions(gameId), true);
      assert.equal(nodeB.authority.adjudicatingGames().length, 0);

      // Adjudication started for move e7e4 directly in Postgres (silent admission, proving publication lost)
      const operationId = randomUUID();
      await adjudicationStore.startAdjudication({
        gameId,
        command: { kind: 'move', uci: 'e7e4' },
        context: {
          operationId,
          color: 'w',
          at: 2000,
          rulesVersion: 'rocky-adjudication@1',
          clockPolicy: 'observed-release-v1',
        },
      });

      // Worker proves, settles, and releases in Postgres; publish no-op simulates lost notice
      const worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 0,
        now: () => clock.now,
        publish: async () => {},
      });
      clock.now = 2500;
      const pass = await worker.runPass();
      assert.equal(pass.settled, 1);
      assert.equal(pass.released, 1);

      // Precondition verification:
      // Node C is STILL cold in authority memory immediately before resync
      assert.equal(nodeC.authority.has(gameId), false);
      assert.equal(nodeC.registry.holdsValidLease(gameId), true);
      // Bob on Node B has received NO move or state broadcast yet
      assert.equal(bobConn.sent.some((m) => m.t === 'move'), false);
      assert.equal(bobConn.sent.filter((m) => m.t === 'state').length, 0);

      // Replica Node B runs AdjudicationResync pass:
      // Node B routes adjudicationChanged to cold owner C (forwarded via Redis queue).
      // Node C's cold reload consumes current durable head; refreshSlot emits nothing to pubsub.
      // Node C's absorbDurable sees empty suffix and emits nothing to pubsub.
      // But B receives ApplyResult with result.state from C, and delivers it to local room via sendStateToRoom!
      const failed = await nodeB.resync.runPass();
      assert.equal(failed, 0);

      // Lease ownership unchanged: Node C is still the owner, Node B did NOT steal the lease
      assert.equal(nodeC.registry.holdsValidLease(gameId), true, 'Node C must remain owner');
      assert.equal(nodeB.registry.holdsValidLease(gameId), false, 'Node B must not steal lease from cold owner C');

      // CRITICAL: Deterministic immediate assertion before any timed wait so unpatched code fails immediately
      const stateMessages = bobConn.sent.filter((m) => m.t === 'state');
      assert.ok(
        stateMessages.some((m) => m.t === 'state' && m.state.ply === 1 && m.state.adjudication === undefined),
        'Bob on replica B must immediately recover committed position and released state',
      );

      // Verify final recovered state details
      const recoveredState = stateMessages.find((m) => m.t === 'state' && m.state.ply === 1);
      assert.ok(recoveredState !== undefined && recoveredState.t === 'state');
      if (recoveredState && recoveredState.t === 'state') {
        assert.equal(recoveredState.state.ply, 1);
        assert.equal(recoveredState.state.adjudication, undefined);
      }

      // Repeated resync must NOT replay ordinary history or send duplicate state broadcasts.
      // Note: Forwarding a command across nodes with options.requestId legitimately emits a
      // commandConfirmed acknowledgment, but must emit ZERO new gameplay/state frames (state, move, ended).
      const stateCountBefore = bobConn.sent.filter((m) => m.t === 'state').length;
      const moveCountBefore = bobConn.sent.filter((m) => m.t === 'move').length;
      const endedCountBefore = bobConn.sent.filter((m) => m.t === 'ended').length;

      const failed2 = await nodeB.resync.runPass();
      assert.equal(failed2, 0);

      const stateCountAfter = bobConn.sent.filter((m) => m.t === 'state').length;
      const moveCountAfter = bobConn.sent.filter((m) => m.t === 'move').length;
      const endedCountAfter = bobConn.sent.filter((m) => m.t === 'ended').length;

      assert.equal(
        stateCountAfter,
        stateCountBefore,
        'Repeated resync pass must not send duplicate state frames (deduplicated by lastFullStateRevision)',
      );
      assert.equal(
        moveCountAfter,
        moveCountBefore,
        'Repeated resync pass must not replay historical move frames',
      );
      assert.equal(
        endedCountAfter,
        endedCountBefore,
        'Repeated resync pass must not send duplicate ended frames',
      );
    } finally {
      await nodeB.close();
      await nodeC.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('invalid join overlapping resync cleans up orphan owner lease with ticket verification', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const node = createNode(redis, store, adjudicationStore, clock);

    try {
      await migrate(pool, migrationsDir());
      // Item 1: Schema-valid absent UUID, not fake-... prefix
      const absentGameId = randomUUID();

      // Client initiates join for nonexistent game, entering gateway joinBuffers
      const clientConn = node.connect();
      node.join(clientConn, absentGameId, 'user-absent');

      // Verify absentGameId is visible in gateway.localGameIds() via joinBuffers
      assert.equal(node.gateway.localGameIds().has(absentGameId), true);

      // Concurrent resync runs, discovers absentGameId from localGameIds.
      // With pre-validation check (authority.knows) before claim:
      // resync fails with unknown_game without leaving an orphan lease.
      const failed = await node.resync.runPass();
      assert.equal(failed, 1, 'Resync route fails for nonexistent game');

      // Client join completes and is rejected with unknown_game
      await waitForCondition('Client join rejected', () => clientConn.sent.some((m) => m.t === 'reject'));
      const rejectMsg = clientConn.sent.find((m) => m.t === 'reject');
      assert.ok(rejectMsg !== undefined && rejectMsg.t === 'reject');
      if (rejectMsg && rejectMsg.t === 'reject') {
        assert.equal(rejectMsg.code, 'unknown_game');
      }

      // 1. Redis owner key is GONE (deleted / never orphaned)
      assert.equal(
        await redis.get(ownerKey(absentGameId)),
        null,
        'Redis owner key for absent game must be cleaned up and not orphaned',
      );
      // 2. Local valid lease is GONE
      assert.equal(
        node.registry.holdsValidLease(absentGameId),
        false,
        'Local valid lease must be removed from ownership registry',
      );
      // 3. Local renewal entry / ticket is GONE
      assert.equal(
        node.registry.captureTicket(absentGameId),
        undefined,
        'No renewal ticket must remain in registry for absent game',
      );
      // 4. Join buffer cleared so localGameIds no longer contains absentGameId
      assert.equal(
        node.gateway.localGameIds().has(absentGameId),
        false,
        'Join buffer must be cleared from localGameIds after rejection',
      );

      // ── Item 2: Controlled async replacement-claim safety routed through production route ──
      // An in-flight operation with a captured ticket must NOT release a newer claim generation
      // if an async dependency failure arrives after release/reclaim of a new generation.
      const { gameId: realGameId, white } = await seedGame(pool);

      let notifyEnteredLoad: (() => void) | undefined;
      const enteredLoadPromise = new Promise<void>((resolve) => {
        notifyEnteredLoad = resolve;
      });
      let resolveResumeLoad: (() => void) | undefined;
      const resumeLoadPromise = new Promise<void>((resolve) => {
        resolveResumeLoad = resolve;
      });

      const originalLoad = store.load.bind(store);
      let routePromise1: Promise<ApplyResult> | undefined;
      try {
        store.load = async (gameId: string, signal?: AbortSignal) => {
          if (gameId === realGameId && notifyEnteredLoad) {
            const notify = notifyEnteredLoad;
            notifyEnteredLoad = undefined;
            notify();
            await resumeLoadPromise;
            throw new AuthorityError('unknown_game', `simulated delayed load failure for ${gameId}`);
          }
          return originalLoad(gameId, signal);
        };

        // Request 1 enters production router.route for realGameId (captures generation 1)
        routePromise1 = node.router.route(realGameId, white, { kind: 'move', uci: 'e2e4' });

        // Wait until Request 1 has claimed ownership in Redis, captured ticket 1, and entered store.load
        await enteredLoadPromise;

        const ticket1 = node.registry.captureTicket(realGameId);
        assert.ok(ticket1 !== undefined, 'Ticket 1 must be captured for Request 1');
        assert.equal(node.registry.isTicketCurrent(ticket1), true);

        // Concurrently release and re-claim on node.registry to advance to claim generation 2
        await node.registry.release(realGameId);
        const claim2 = await node.registry.claim(realGameId);
        assert.equal(claim2.owned, true);
        const ticket2 = node.registry.captureTicket(realGameId);
        assert.ok(ticket2 !== undefined);
        assert.notEqual(ticket1.claimGeneration, ticket2.claimGeneration, 'Generation must advance on re-claim');
        assert.equal(node.registry.isTicketCurrent(ticket1), false, 'Ticket 1 is now stale');
        assert.equal(node.registry.isTicketCurrent(ticket2), true, 'Ticket 2 is now current');

        // Now trigger the delayed dependency failure for Request 1
        resolveResumeLoad!();

        // Request 1 must reject with unknown_game
        await assert.rejects(routePromise1, (err: unknown) => {
          return err instanceof AuthorityError && err.code === 'unknown_game';
        });

        // CRITICAL ASSERTION: The NEW Redis key and generation 2 ticket MUST REMAIN intact.
        // If production lacked ticket verification, Request 1's cleanup would have deleted ticket2's lease!
        assert.equal(
          node.registry.isTicketCurrent(ticket2),
          true,
          'Newer generation ticket must remain current after stale failure cleanup',
        );
        assert.equal(
          node.registry.holdsValidLease(realGameId),
          true,
          'Local valid lease for generation 2 must remain held',
        );
        assert.equal(
          await redis.get(ownerKey(realGameId)),
          node.nodeId,
          'Redis owner key must remain owned by this node under generation 2',
        );
      } finally {
        store.load = originalLoad;
        resolveResumeLoad?.();
        await routePromise1?.catch(() => undefined);
      }
    } finally {
      await node.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('prevalidation no-orphan: absent UUID fails existence before claim and never creates owner key or ticket', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const node = createNode(redis, store, adjudicationStore, clock);

    try {
      await migrate(pool, migrationsDir());
      const absentGameId = randomUUID();

      // Initially no lease or key in Redis
      assert.equal(node.registry.holdsValidLease(absentGameId), false);
      assert.equal(await redis.get(ownerKey(absentGameId)), null);

      // Route server ADJUDICATION discovery for schema-valid absent UUID.
      // Pre-validation existence check (authority.knows) fails BEFORE any ownership claim in Redis.
      await assert.rejects(
        node.router.route(absentGameId, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' }),
        (err: unknown) => {
          assert.ok(err instanceof AuthorityError);
          assert.equal(err.code, 'unknown_game');
          return true;
        },
      );

      // Verify that NO owner key, local lease, or renewal ticket was ever created
      assert.equal(
        await redis.get(ownerKey(absentGameId)),
        null,
        'Redis owner key must not be created for absent game ID',
      );
      assert.equal(
        node.registry.holdsValidLease(absentGameId),
        false,
        'Local lease must not be held for absent game ID',
      );
      assert.equal(
        node.registry.captureTicket(absentGameId),
        undefined,
        'No renewal ticket must exist for absent game ID',
      );
    } finally {
      await node.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('shared/existing claim safety: pre-execution read failure on shared claim preserves valid ticket and key', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const node = createNode(redis, store, adjudicationStore, clock);

    const { gameId } = await seedGame(pool);

    let notifyEnteredKnows: (() => void) | undefined;
    const enteredKnowsPromise = new Promise<void>((resolve) => {
      notifyEnteredKnows = resolve;
    });
    let resolveResumeKnows: (() => void) | undefined;
    const resumeKnowsPromise = new Promise<void>((resolve) => {
      resolveResumeKnows = resolve;
    });

    const originalKnows = node.authority.knows.bind(node.authority);
    node.authority.knows = async (id: string) => {
      if (id === gameId && notifyEnteredKnows) {
        const notify = notifyEnteredKnows;
        notifyEnteredKnows = undefined;
        notify();
        await resumeKnowsPromise;
      }
      return originalKnows(id);
    };

    const originalLoad = store.load.bind(store);
    let failLoad = false;
    store.load = async (id: string, signal?: AbortSignal) => {
      if (id === gameId && failLoad) {
        throw new AuthorityError('invalid_command', `simulated pre-execution read failure for ${id}`);
      }
      return originalLoad(id, signal);
    };

    const originalClaim = node.registry.claim.bind(node.registry);
    let secondClaimReached = false;
    let knowsResumed = false;
    node.registry.claim = async (id: string) => {
      if (id === gameId && knowsResumed) {
        secondClaimReached = true;
      }
      return originalClaim(id);
    };

    let adjRoutePromise: Promise<ApplyResult> | undefined;
    try {
      // Request 1: Server ADJUDICATION discovery routes adjudicationChanged
      adjRoutePromise = node.router.route(gameId, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' });

      // Wait until Request 1 is paused in the existence check before claim
      await enteredKnowsPromise;

      // Meanwhile, another operation establishes a valid claim and ticket T
      const claim2 = await node.registry.claim(gameId);
      assert.equal(claim2.owned, true);
      assert.equal(claim2.nodeId, node.nodeId);
      const ticketT = node.registry.captureTicket(gameId);
      assert.ok(ticketT !== undefined);
      assert.equal(node.registry.isTicketCurrent(ticketT), true);

      // Arm pre-execution read failure for Request 1
      failLoad = true;
      knowsResumed = true;

      // Resume Request 1: completes knows(), then proceeds to claimOwnership() -> registry.claim()
      // under the existing valid lease, and inside applyLocal reloadFromLog -> store.load fails.
      resolveResumeKnows!();

      // Request 1 rejects with invalid_command
      await assert.rejects(adjRoutePromise, (err: unknown) => {
        return err instanceof AuthorityError && err.code === 'invalid_command';
      });

      // Verify that Request 1 actually reached the second registry.claim after knows() was resumed
      assert.equal(secondClaimReached, true, 'Second registry.claim must be reached after suspended knows');

      // CRITICAL ASSERTION: The continuous ticket generation and Redis owner key MUST REMAIN INTACT!
      const ticketAfter = node.registry.captureTicket(gameId);
      assert.ok(ticketAfter !== undefined);
      assert.equal(ticketAfter.claimGeneration, ticketT.claimGeneration, 'Same continuous ticket generation must be retained');
      assert.equal(node.registry.isTicketCurrent(ticketT), true, 'Ticket T must remain current');
      assert.equal(node.registry.holdsValidLease(gameId), true, 'Valid lease must remain held');
      assert.equal(await redis.get(ownerKey(gameId)), node.nodeId, 'Redis owner key must remain');
    } finally {
      node.authority.knows = originalKnows;
      store.load = originalLoad;
      node.registry.claim = originalClaim;
      resolveResumeKnows?.();
      await adjRoutePromise?.catch(() => undefined);
      await node.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('valid pending join coverage: resync overlapping real join preserves valid game and completes', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const node = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId, white, black } = await seedGame(pool);

      // Client initiates join for real game, entering joinBuffers
      const clientConn = node.connect();
      node.join(clientConn, gameId, black);

      // Verify real game is in localGameIds via pending join buffer
      assert.equal(node.gateway.localGameIds().has(gameId), true);

      // Concurrent resync runs: valid pending idle join succeeds without acquiring an idle lease
      const failed = await node.resync.runPass();
      assert.equal(failed, 0, 'Resync must succeed for valid pending game');

      // Client join completes successfully
      await waitForCondition('Client joined', () => clientConn.sent.some((m) => m.t === 'joined'));
      const joinedMsg = clientConn.sent.find((m) => m.t === 'joined');
      assert.ok(joinedMsg !== undefined && joinedMsg.t === 'joined');

      // Room is active; idle resync did not claim ownership or create a Redis owner key
      assert.equal(node.gateway.hasLocalSessions(gameId), true);
      assert.equal(node.registry.holdsValidLease(gameId), false);
      assert.equal(await redis.get(ownerKey(gameId)), null);

      // Legitimate actor command through router acquires the ownership lease
      await node.router.route(gameId, white, { kind: 'move', uci: 'e2e4' });
      assert.equal(node.registry.holdsValidLease(gameId), true);
      assert.equal(await redis.get(ownerKey(gameId)), node.nodeId);
    } finally {
      await node.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('cleanup failure during missing-game handling propagates error with cause without silent discard', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const node = createNode(redis, store, adjudicationStore, clock);

    const originalRelease = node.registry.release.bind(node.registry);
    const originalApply = node.authority.apply.bind(node.authority);

    let routePromise: Promise<ApplyResult> | undefined;
    try {
      const { gameId, white } = await seedGame(pool);

      // Force lease to be held
      const claim = await node.registry.claim(gameId);
      assert.equal(claim.owned, true);

      // Mock release on node.registry to fail
      node.registry.release = async () => {
        throw new Error('simulated redis release connection error');
      };

      // Mock apply to fail with unknown_game
      node.authority.apply = async () => {
        throw new AuthorityError('unknown_game', 'simulated unknown game');
      };

      // Route command: apply fails with unknown_game, cleanup attempts release, release fails!
      // Must NOT silently swallow release failure; must propagate error with cause!
      routePromise = node.router.route(gameId, white, { kind: 'move', uci: 'e2e4' });
      await assert.rejects(
        routePromise,
        (err: unknown) => {
          assert.ok(err instanceof AuthorityError);
          assert.equal(err.code, 'unknown_game');
          assert.equal(err.message, 'simulated unknown game');
          // Raw sentinel / connection details must NOT leak in public reject message
          assert.equal(err.message.includes('simulated redis release connection error'), false);
          // But internal cause is preserved
          assert.ok(err.cause instanceof Error);
          assert.equal(err.cause.message, 'simulated redis release connection error');
          return true;
        },
      );
    } finally {
      node.registry.release = originalRelease;
      node.authority.apply = originalApply;
      await routePromise?.catch(() => undefined);
      await node.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('idle watched spectator room does not acquire persistent ownership across resync passes or ordinary durable moves', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const node = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId } = await seedGame(pool);

      const spectatorConn = node.connect();
      spectatorConn.deliver({ t: 'join', gameId });
      await waitForCondition('Spectator joined', () => spectatorConn.sent.some((m) => m.t === 'joined'));

      assert.equal(node.gateway.hasLocalSessions(gameId), true);
      assert.equal(node.gateway.localGameIds().has(gameId), true);
      assert.equal(node.gateway.observedRevisionFor(gameId), 0);
      assert.equal(await redis.get(ownerKey(gameId)), null);
      assert.equal(node.registry.holdsValidLease(gameId), false);
      assert.equal(node.registry.captureTicket(gameId), undefined);

      // Pass 1: idle watched room at observedRevision 0 must not claim Redis ownership
      const failed1 = await node.resync.runPass();
      assert.equal(failed1, 0);
      assert.equal(await redis.get(ownerKey(gameId)), null, 'Pass 1 must not create Redis owner key for idle room');
      assert.equal(node.registry.holdsValidLease(gameId), false, 'Pass 1 must not acquire local lease for idle room');
      assert.equal(node.registry.captureTicket(gameId), undefined, 'Pass 1 must not capture renewal ticket for idle room');
      assert.equal(node.gateway.hasLocalSessions(gameId), true, 'Spectator room must remain joined');

      // Append a genuine ordinary move directly to the durable store (revision advances without adjudication)
      const baseEvents = await store.load(gameId);
      const baseGame = Game.fromEvents(baseEvents.map((e) => e.event));
      const played = baseGame.playMove('e2e4', 2100);
      await store.append(gameId, 0, played.events);

      // Pass 2: ordinary durable suffix after observedRevision 0 must still skip ownership claim
      const failed2 = await node.resync.runPass();
      assert.equal(failed2, 0);
      assert.equal(await redis.get(ownerKey(gameId)), null, 'Pass 2 must not create Redis owner key after ordinary move');
      assert.equal(node.registry.holdsValidLease(gameId), false, 'Pass 2 must not acquire local lease after ordinary move');
      assert.equal(node.registry.captureTicket(gameId), undefined, 'Pass 2 must not capture renewal ticket after ordinary move');
      assert.equal(node.gateway.hasLocalSessions(gameId), true, 'Spectator room must remain joined after Pass 2');
    } finally {
      await node.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('resync recovers same-revision stopped state when room observed settled move but lost state broadcast', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const node = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId } = await seedGame(pool, FEN_MATE1);

      const spectatorConn = node.connect();
      spectatorConn.deliver({ t: 'join', gameId });
      await waitForCondition('Spectator joined', () => spectatorConn.sent.some((m) => m.t === 'joined'));

      // Start adjudication for non-terminal move e7e4 in Postgres
      await adjudicationStore.startAdjudication({
        gameId,
        command: { kind: 'move', uci: 'e7e4' },
        context: {
          operationId: randomUUID(),
          color: 'w',
          at: 2000,
          rulesVersion: 'rocky-adjudication@1',
          clockPolicy: 'observed-release-v1',
        },
      });

      // Worker settles move into STOPPED state; publish throws to block immediate release and release sweep
      const worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 1_000,
        now: () => clock.now,
        publish: async () => {
          throw new Error('simulated settlement notice failure');
        },
      });
      clock.now = 2500;
      const pass = await worker.runPass();
      assert.equal(pass.settled, 1);
      assert.equal(pass.released, 0);

      // Obtain the actual MovePlayed broadcast from detached recovery read and deliver ONLY the move frame
      const detached = await node.authority.readRecovery(gameId, 0);
      assert.equal(detached.state.adjudication, 'stopped');
      const move = detached.missed.find((m) => m.t === 'move');
      assert.ok(move !== undefined && move.t === 'move');

      await redis.publish(gameChannel(gameId), JSON.stringify({ origin: 'other-node', msg: move }));
      await waitForCondition('Spectator received move frame', () => spectatorConn.sent.some((m) => m.t === 'move'));

      // Room observed the move's revision (head), but lost the same-revision stopped state and holds no lease
      assert.equal(node.gateway.observedRevisionFor(gameId), move.stateRevision);
      assert.equal(spectatorConn.sent.some((m) => m.t === 'state' && m.state.adjudication === 'stopped'), false);
      assert.deepEqual(node.gateway.watchedAdjudicatingGames(), []);
      assert.equal(await redis.get(ownerKey(gameId)), null);
      assert.equal(node.registry.holdsValidLease(gameId), false);

      // Resync detects preceding AdjudicationResolved covering observed MovePlayed, recovers STOPPED state and claims lease
      const failed = await node.resync.runPass();
      assert.equal(failed, 0);
      assert.equal(node.registry.holdsValidLease(gameId), true);
      assert.equal(await redis.get(ownerKey(gameId)), node.nodeId);
      assert.ok(
        spectatorConn.sent.some((m) => m.t === 'state' && m.state.adjudication === 'stopped'),
        'Room must receive the recovered stopped state at the same revision',
      );
    } finally {
      await node.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('flag expiry on the closed-graph legacy position admits, settles one dead_position and publishes one terminal frame to the remote room', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const nodeA = createNode(redis, store, adjudicationStore, clock);
    const nodeB = createNode(redis, store, adjudicationStore, clock);
    let worker: AdjudicationWorker | undefined;

    try {
      const { gameId } = await seedGame(pool, FEN_CLOSED_DEAD);

      // Mirror the domain fixture: the legal legacy black move e8d8 at 1200 closes the board and
      // hands the move to White. Append it before either node loads the game so all copies agree.
      const legacy = Game.fromEvents((await store.load(gameId)).map((entry) => entry.event));
      const played = legacy.playMove('e8d8', 1200);
      await store.append(gameId, 0, played.events);
      const deadline = played.game.flagDeadline;
      if (deadline === null) throw new Error('expected a running clock with a flag deadline');
      assert.equal(played.game.turn, 'w');
      assert.equal(played.game.ply, 1);

      // Owner A loads the same legacy head and holds the lease; its copy must admit and publish.
      assert.equal((await nodeA.registry.claim(gameId)).owned, true);
      assert.equal(await nodeA.authority.ensureLoaded(gameId), true);
      assert.equal(nodeA.authority.getState(gameId).adjudication, undefined);
      assert.equal(nodeA.authority.getState(gameId).status.over, false);

      // Anonymous spectator joins the remote replica before admission.
      const spectator = nodeB.connect();
      spectator.deliver({ t: 'join', gameId });
      await waitForCondition('spectator joined on node B', () => spectator.sent.some((m) => m.t === 'joined'));
      assert.equal(nodeB.authority.has(gameId), true);
      assert.equal(nodeB.registry.holdsValidLease(gameId), false);

      // Past the real 180s deadline the owner admits the server flag expiry as an obligation.
      clock.now = Math.ceil(deadline) + 1_000;
      const admitted = await nodeA.router.route(gameId, FLAG_ACTOR, { kind: 'expireFlag' });
      assert.deepEqual(admitted.events.map((e) => e.type), ['AdjudicationStarted']);
      assert.equal(nodeA.authority.getState(gameId).adjudication, 'proving');
      assert.equal(nodeA.authority.getState(gameId).status.over, false);
      const admittedTypes = (await store.load(gameId)).map((entry) => entry.event.type);
      assert.equal(admittedTypes.at(-1), 'AdjudicationStarted');
      assert.equal(admittedTypes.includes('GameEnded'), false, 'admission must not end the game before proof settles');
      await waitForCondition('spectator observed proving on node B', () =>
        spectator.sent.some((m) => m.t === 'state' && m.state.adjudication === 'proving'),
      );
      assert.equal(spectator.sent.some((m) => m.t === 'ended'), false, 'no terminal frame before settlement');

      // The real worker proves through PgAdjudicationStore; owner A publishes the durable change.
      worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 0,
        now: () => clock.now,
        publish: routedAdjudicationChange({
          authority: nodeA.authority,
          router: nodeA.router,
          hasLocalSessions: () => true,
        }),
      });

      let settled = 0;
      let released = 0;
      for (let attempt = 0; attempt < 100 && settled === 0; attempt++) {
        const pass = await worker.runPass();
        settled += pass.settled;
        released += pass.released;
        assert.equal(pass.failed, 0);
        if (settled === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(settled, 1, 'the flag expiry must settle exactly one adjudication');
      assert.equal(released, 0, 'a terminal dead_position settlement releases no clock');

      // One durable ending, and no second settlement after it.
      const endings = (await store.load(gameId))
        .map((entry) => entry.event)
        .filter((event) => event.type === 'GameEnded');
      assert.equal(endings.length, 1);
      const ended = endings[0]!;
      assert.equal(ended.type, 'GameEnded');
      if (ended.type === 'GameEnded') {
        assert.equal(ended.result, '1/2-1/2');
        assert.equal(ended.termination, 'dead_position');
        assert.equal(ended.winner, null);
      }

      // Exactly one matching terminal frame reached the connected remote room.
      await waitForCondition('spectator received terminal frame on node B', () => spectator.all('ended').length > 0);
      const terminals = spectator.all('ended').filter((m) => m.gameId === gameId);
      assert.equal(terminals.length, 1, 'the remote room must see exactly one terminal frame');
      assert.equal(terminals[0]!.result, '1/2-1/2');
      assert.equal(terminals[0]!.termination, 'dead_position');
      assert.equal(terminals[0]!.winner, null);

      // A further pass after the terminal frame must neither settle nor release anything.
      const quiet = await worker.runPass();
      assert.equal(quiet.settled, 0, 'the settled adjudication must not settle a second time');
      assert.equal(quiet.released, 0, 'the settled adjudication must not release a clock');
      assert.equal(
        spectator.all('ended').filter((m) => m.gameId === gameId).length,
        1,
        'the remote room must still hold exactly one terminal frame',
      );
    } finally {
      try {
        await worker?.stop();
      } finally {
        await nodeA.close();
        await nodeB.close();
        await redis.quit().catch(() => undefined);
      }
    }
  });
});

const DEAD_ROOT_LEGAL_MOVE_CASES = [
  {
    name: 'a mobile pawn behind a locked wall cannot prevent a dead-position draw on replay',
    label: 'Futile pawn',
    fen: '8/1p1k1p1p/pPp1pPpP/P1P1P1P1/5K2/8/P7/8 w - - 1 2',
    turn: 'w' as const,
    uci: 'a2a4',
  },
  {
    name: 'the only legal reply captures the rook, so the root is already dead before Kxa2',
    label: 'Forced capture',
    fen: '8/8/8/8/8/8/r1k5/K7 w - - 0 1',
    turn: 'w' as const,
    uci: 'a1a2',
  },
  {
    name: 'Line 26 e8d8 settles the dead root before a legal move and replays one terminal result',
    label: 'Line 26',
    fen: FEN_CLOSED_DEAD,
    turn: 'b' as const,
    uci: 'e8d8',
  },
  {
    name: 'a legal move on the Family C Line 137 dead root admits, settles one dead_position without applying the move, and replays terminal',
    label: 'Line 137',
    fen: FEN_FAMILY_C_LINE137,
    turn: 'b' as const,
    uci: 'h7h6',
  },
  {
    name: 'a legal futile pawn advance g4g5 on the corpus Line 15 dead root admits, settles one dead_position without applying the move, and replays terminal',
    label: 'Line 15',
    fen: FEN_CORPUS_LINE15,
    turn: 'w' as const,
    uci: 'g4g5',
  },
] as const;

for (const deadCase of DEAD_ROOT_LEGAL_MOVE_CASES) {
  stackTest(deadCase.name, async () => {
    await withTestDatabase(async ({ pool }) => {
      const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
      const store = new PostgresEventStore(pool);
      const adjudicationStore = new PgAdjudicationStore(pool);
      const clock = { now: 2000 };
      const nodeA = createNode(redis, store, adjudicationStore, clock);
      const nodeB = createNode(redis, store, adjudicationStore, clock);
      let worker: AdjudicationWorker | undefined;

      try {
        const { gameId, white, black } = await seedGame(pool, deadCase.fen);
        const mover = deadCase.turn === 'w' ? white : black;

        // Owner A claims and loads the live dead root at ply 0.
        assert.equal((await nodeA.registry.claim(gameId)).owned, true);
        assert.equal(await nodeA.authority.ensureLoaded(gameId), true);
        const root = nodeA.authority.getState(gameId);
        assert.equal(root.turn, deadCase.turn);
        assert.equal(root.ply, 0);
        assert.equal(root.fen, deadCase.fen);
        assert.equal(root.adjudication, undefined);
        assert.equal(root.status.over, false);

        // Anonymous spectator joins the remote replica before admission.
        const spectator = nodeB.connect();
        spectator.deliver({ t: 'join', gameId });
        await waitForCondition('spectator joined on node B', () => spectator.sent.some((m) => m.t === 'joined'));
        assert.equal(nodeB.authority.has(gameId), true);
        assert.equal(nodeB.registry.holdsValidLease(gameId), false);

        // The real endpoint admits the legal move as a durable proof obligation.
        const admitted = await nodeA.router.route(gameId, mover, { kind: 'move', uci: deadCase.uci });
        assert.deepEqual(admitted.events.map((e) => e.type), ['AdjudicationStarted']);
        assert.equal(nodeA.authority.getState(gameId).adjudication, 'proving');
        assert.equal(nodeA.authority.getState(gameId).status.over, false);
        // The proposed move is suspended behind the proof and must not be applied.
        assert.equal(nodeA.authority.getState(gameId).ply, 0);
        assert.equal(nodeA.authority.getState(gameId).fen, deadCase.fen);
        const admittedTypes = (await store.load(gameId)).map((entry) => entry.event.type);
        assert.equal(admittedTypes.at(-1), 'AdjudicationStarted');
        assert.equal(admittedTypes.includes('MovePlayed'), false, `admission must not apply ${deadCase.uci}`);
        assert.equal(admittedTypes.includes('GameEnded'), false, 'admission must not end the game before proof settles');
        await waitForCondition('spectator observed proving on node B', () =>
          spectator.sent.some((m) => m.t === 'state' && m.state.adjudication === 'proving'),
        );
        assert.equal(spectator.sent.some((m) => m.t === 'ended'), false, 'no terminal frame before settlement');
        assert.equal(spectator.sent.some((m) => m.t === 'move'), false, 'no move frame before settlement');

        // The real worker proves the dead root through PgAdjudicationStore; owner A publishes the durable change.
        worker = new AdjudicationWorker({
          store: adjudicationStore,
          executorId: randomUUID(),
          sliceBudget: 5_000,
          releaseGraceMs: 0,
          now: () => clock.now,
          publish: routedAdjudicationChange({
            authority: nodeA.authority,
            router: nodeA.router,
            hasLocalSessions: () => true,
          }),
        });

        clock.now = 2_500;
        let settled = 0;
        let released = 0;
        for (let attempt = 0; attempt < 100 && settled === 0; attempt++) {
          const pass = await worker.runPass();
          settled += pass.settled;
          released += pass.released;
          assert.equal(pass.failed, 0);
          if (settled === 0) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(settled, 1, `the ${deadCase.label} dead root must settle exactly one adjudication`);
        assert.equal(released, 0, 'a terminal dead_position settlement releases no clock');

        // Durable log: one resolution, one draw ending, and no applied move or live stop.
        const events = (await store.load(gameId)).map((entry) => entry.event);
        assert.equal(events.filter((event) => event.type === 'AdjudicationResolved').length, 1);
        assert.equal(events.filter((event) => event.type === 'MovePlayed').length, 0, `${deadCase.uci} must never be applied`);
        assert.equal(
          events.some((event) => event.type === 'AdjudicationClocksStarted'),
          false,
          'a terminal settlement starts no live clock',
        );
        const endings = events.filter((event) => event.type === 'GameEnded');
        assert.equal(endings.length, 1);
        const ended = endings[0]!;
        assert.equal(ended.type, 'GameEnded');
        if (ended.type === 'GameEnded') {
          assert.equal(ended.result, '1/2-1/2');
          assert.equal(ended.termination, 'dead_position');
          assert.equal(ended.winner, null);
        }

        // Exactly one matching terminal frame reached the connected remote room, and no move frame.
        await waitForCondition('spectator received terminal frame on node B', () => spectator.all('ended').length > 0);
        const terminals = spectator.all('ended').filter((m) => m.gameId === gameId);
        assert.equal(terminals.length, 1, 'the remote room must see exactly one terminal frame');
        assert.equal(terminals[0]!.result, '1/2-1/2');
        assert.equal(terminals[0]!.termination, 'dead_position');
        assert.equal(terminals[0]!.winner, null);
        assert.equal(
          spectator.all('move').filter((m) => m.gameId === gameId).length,
          0,
          `${deadCase.uci} must never reach clients as a move`,
        );

        // Durable replay reproduces the terminal state from the log alone.
        const replay = Game.fromEvents(events);
        assert.ok(replay.status.over, 'replay must reproduce a terminal status');
        if (!replay.status.over) throw new Error('expected a terminal replay status');
        assert.equal(replay.status.termination, 'dead_position');
        assert.equal(replay.status.result, '1/2-1/2');
        assert.equal(replay.status.winner, null);
        assert.equal(replay.ply, 0);
        assert.equal(replay.fen, deadCase.fen);
        assert.equal(replay.moves.length, 0, 'replay must hold no applied move');
        assert.equal(replay.stoppedClock, null, 'a terminal settlement leaves no managed stop to release');

        // A further pass after the terminal frame must neither settle nor release anything.
        const quiet = await worker.runPass();
        assert.equal(quiet.settled, 0, 'the settled adjudication must not settle a second time');
        assert.equal(quiet.released, 0, 'the settled adjudication must not release a clock');
        assert.equal(
          spectator.all('ended').filter((m) => m.gameId === gameId).length,
          1,
          'the remote room must still hold exactly one terminal frame',
        );
      } finally {
        try {
          await worker?.stop();
        } finally {
          await nodeA.close();
          await nodeB.close();
          await redis.quit().catch(() => undefined);
        }
      }
    });
  });
}

test('AdjudicationResync repairs watched ordinary terminal games read-only under fallbackBatchSize caps without routing', async () => {
  const log = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 2000, log);
  const routed: string[] = [];
  const spyRouter: CommandRouter = {
    route: async (gameId, userId, cmd) => {
      routed.push(gameId);
      return authority.apply(gameId, userId, cmd);
    },
  };
  const gateway = new RealtimeGateway(authority, pubsub, new SimpleTokenVerifier(), () => 2000, spyRouter);
  const resync = new AdjudicationResync({
    authority,
    router: spyRouter,
    watched: gateway,
    fallbackBatchSize: 1,
  });

  const ids = ['g-a-active', 'g-b-term1', 'g-c-term2'];
  for (const id of ids) {
    const created = Game.create({
      gameId: id,
      players: { white: 'w1', black: 'b1' },
      timeControl: TC,
      rated: false,
      at: 1000,
    });
    await log.append(id, -1, created.events);
  }

  const conns = ids.map((id, idx) => {
    const conn = new InMemoryConnection(`conn-${idx}`);
    gateway.handleConnection(conn);
    conn.deliver({ t: 'join', gameId: id });
    return conn;
  });
  for (const conn of conns) {
    await waitForCondition('spectator joined', () => conn.sent.some((m) => m.t === 'joined'));
  }

  // Append an ordinary move to g-a-active, and ordinary resignations to g-b-term1 & g-c-term2 directly to log
  // (simulating lost terminal pubsub notices).
  const activeMove = Game.fromEvents((await log.load(ids[0]!)).map((e) => e.event)).playMove('e2e4', 1100);
  await log.append(ids[0]!, 0, activeMove.events);
  const term1 = Game.fromEvents((await log.load(ids[1]!)).map((e) => e.event)).resign('b', 1200);
  await log.append(ids[1]!, 0, term1.events);
  const term2 = Game.fromEvents((await log.load(ids[2]!)).map((e) => e.event)).resign('w', 1300);
  await log.append(ids[2]!, 0, term2.events);

  // Pass 1 checks g-a-active (no-op), Pass 2 repairs g-b-term1, Pass 3 repairs g-c-term2 (fallbackBatchSize = 1).
  assert.equal(await resync.runPass(), 0);
  assert.equal(conns[1]!.sent.some((m) => m.t === 'state' && m.state.status.over), false);
  assert.equal(await resync.runPass(), 0);
  assert.equal(conns[1]!.sent.some((m) => m.t === 'state' && m.state.status.over), true);
  assert.equal(conns[2]!.sent.some((m) => m.t === 'state' && m.state.status.over), false);
  assert.equal(await resync.runPass(), 0);
  assert.equal(conns[2]!.sent.some((m) => m.t === 'state' && m.state.status.over), true);

  assert.deepEqual(routed, [], 'ordinary terminal repair must not route or claim ownership');
  assert.equal(gateway.observedRevisionFor(ids[1]!), 1);
  assert.equal(gateway.observedRevisionFor(ids[2]!), 1);

  // Subsequent passes send zero duplicate state frames.
  const term1StatesBefore = conns[1]!.sent.filter((m) => m.t === 'state').length;
  const term2StatesBefore = conns[2]!.sent.filter((m) => m.t === 'state').length;
  assert.equal(await resync.runPass(), 0);
  assert.equal(await resync.runPass(), 0);
  assert.equal(conns[1]!.sent.filter((m) => m.t === 'state').length, term1StatesBefore);
  assert.equal(conns[2]!.sent.filter((m) => m.t === 'state').length, term2StatesBefore);
  assert.deepEqual(routed, []);

  for (const conn of conns) conn.close();
});

test('AdjudicationResync clears stale proving copy after remote forward while preserving local owner and concurrent reload', async () => {
  const makeAdmission = (log: InMemoryEventLog): AdjudicationAdmission => ({
    rulesVersion: 'rocky-adjudication@1',
    clockPolicy: 'observed-release-v1',
    start: async (params) => {
      const logged = await log.load(params.gameId);
      const game = Game.fromEvents(logged.map((e) => e.event));
      const op = 'prepared' in params
        ? params.prepared
        : (() => {
            const prep = prepareAuthoritativeCommand(game, params.command, params.context);
            if (prep.kind === 'noop') throw new Error('unexpected noop');
            return prep.operation;
          })();
      const started: AdjudicationStartedEvent = {
        type: 'AdjudicationStarted',
        gameId: op.gameId,
        operationId: op.operationId,
        baseRevision: op.baseRevision,
        at: op.at,
        rulesVersion: op.rulesVersion,
        prepared: op,
        ...(op.clockPolicy ? { clockPolicy: op.clockPolicy } : {}),
      };
      await log.append(params.gameId, logged.length - 1, [started]);
      return { status: 'started' };
    },
  });

  // Part A: with ownership wired, remote proving reply clears local stale copy on first forward.
  {
    const log = new InMemoryEventLog();
    const pubsub = new InMemoryPubSub();
    const created = Game.create({
      gameId: 'g-stale-1',
      players: { white: 'w', black: 'b' },
      timeControl: TC,
      rated: false,
      at: 1000,
      initialFen: FEN_MATE1,
    });
    await log.append('g-stale-1', -1, created.events);
    const authority = new GameAuthority(pubsub, () => 2000, log, { adjudication: makeAdmission(log) });
    await authority.ensureLoaded('g-stale-1');
    await authority.apply('g-stale-1', 'w', { kind: 'move', uci: 'e7e4' });
    assert.deepEqual(authority.adjudicatingGames(), ['g-stale-1']);

    const provingState = authority.getState('g-stale-1');
    let forwardCount = 0;
    let holdsLease = false;
    const resync = new AdjudicationResync({
      authority,
      ownership: { holdsValidLease: () => holdsLease },
      router: {
        route: async () => {
          forwardCount += 1;
          return { events: [], broadcasts: [], state: provingState };
        },
      },
    });

    assert.equal(await resync.runPass(), 0);
    assert.equal(forwardCount, 1);
    assert.deepEqual(authority.adjudicatingGames(), []);
    assert.equal(authority.has('g-stale-1'), false);

    assert.equal(await resync.runPass(), 0);
    assert.equal(forwardCount, 1, 'no endless per-second forwards after stale non-owned copy is cleared');

    // Part B: without ownership, single-node proving at same revision is preserved, whereas diverged remote clears.
    await authority.ensureLoaded('g-stale-1');
    assert.deepEqual(authority.adjudicatingGames(), ['g-stale-1']);
    let singleNodeCalls = 0;
    const singleNodeResync = new AdjudicationResync({
      authority,
      router: {
        route: async () => {
          singleNodeCalls += 1;
          return { events: [], broadcasts: [], state: provingState };
        },
      },
    });
    assert.equal(await singleNodeResync.runPass(), 0);
    assert.equal(singleNodeCalls, 1);
    assert.deepEqual(authority.adjudicatingGames(), ['g-stale-1'], 'single-node proving copy must remain active');

    // Part C: concurrent reloadFromLog + lease claim during forward must NOT be evicted.
    let releaseRoute!: () => void;
    const routeGate = new Promise<void>((resolve) => {
      releaseRoute = resolve;
    });
    let enteredRoute!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredRoute = resolve;
    });
    const racingResync = new AdjudicationResync({
      authority,
      ownership: { holdsValidLease: () => holdsLease },
      router: {
        route: async () => {
          enteredRoute();
          await routeGate;
          return { events: [], broadcasts: [], state: { ...provingState, stateRevision: provingState.stateRevision + 1, adjudication: undefined } };
        },
      },
    });
    const passP = racingResync.runPass();
    await enteredPromise;
    holdsLease = true;
    await authority.reloadFromLog('g-stale-1');
    releaseRoute();
    assert.equal(await passP, 0);
    assert.equal(authority.has('g-stale-1'), true, 'local takeover reload must never be evicted by stale forward');
  }
});

stackTest('resync recovers lost terminal result for watched ordinary game on standby replica without claiming a lease', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const nodeB = createNode(redis, store, adjudicationStore, clock);

    try {
      const { gameId, white } = await seedGame(pool);

      // Bob joins on standby Node B (no Redis lease claimed for this game).
      const bobConn = nodeB.connect();
      nodeB.join(bobConn, gameId, white);
      await waitForCondition('Bob joined on standby node B', () => bobConn.sent.some((m) => m.t === 'joined'));
      assert.equal(nodeB.gateway.observedRevisionFor(gameId), 0);
      assert.equal(nodeB.registry.holdsValidLease(gameId), false);
      assert.equal(await redis.get(ownerKey(gameId)), null);

      // Ordinary move + resignation commit in Postgres without pubsub reaching Node B (lost terminal notice).
      const baseGame = Game.fromEvents((await store.load(gameId)).map((e) => e.event));
      const moved = baseGame.playMove('e2e4', 2100);
      const resigned = moved.game.resign('b', 2200);
      await store.append(gameId, 0, [...moved.events, ...resigned.events]);

      assert.equal(bobConn.sent.some((m) => m.t === 'ended'), false);
      assert.equal(bobConn.sent.some((m) => m.t === 'state' && m.state.status.over), false);

      // Resync repairs Bob's watched room read-only without claiming any Redis lease or consumer.
      const failed = await nodeB.resync.runPass();
      assert.equal(failed, 0);

      const terminalState = bobConn.sent.find((m) => m.t === 'state' && m.state.status.over);
      assert.ok(terminalState !== undefined && terminalState.t === 'state', 'watched client must recover terminal state');
      if (terminalState && terminalState.t === 'state' && terminalState.state.status.over) {
        assert.equal(terminalState.state.status.termination, 'resignation');
        assert.equal(terminalState.state.status.result, '1-0');
        assert.equal(terminalState.state.ply, 1);
        assert.equal(terminalState.state.stateRevision, 2);
      }

      assert.equal(nodeB.registry.holdsValidLease(gameId), false, 'standby must not claim lease for terminal repair');
      assert.equal(await redis.get(ownerKey(gameId)), null, 'no Redis owner key must be created for terminal repair');
      assert.equal(nodeB.consumer.isConsuming(gameId), false);

      // Repeated resync pass emits zero duplicate state or ended frames.
      const stateCountBefore = bobConn.sent.filter((m) => m.t === 'state').length;
      assert.equal(await nodeB.resync.runPass(), 0);
      assert.equal(bobConn.sent.filter((m) => m.t === 'state').length, stateCountBefore);
      assert.equal(await redis.get(ownerKey(gameId)), null);
    } finally {
      await nodeB.close();
      await redis.quit().catch(() => undefined);
    }
  });
});

stackTest('remote takeover clears stale proving copy on former owner and stops endless per-second forwards', async () => {
  await withTestDatabase(async ({ pool }) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    const store = new PostgresEventStore(pool);
    const adjudicationStore = new PgAdjudicationStore(pool);
    const clock = { now: 2000 };
    const nodeA = createNode(redis, store, adjudicationStore, clock);
    const nodeB = createNode(redis, store, adjudicationStore, clock);

    let forwardApplyCount = 0;
    const origApplyB = nodeB.authority.apply.bind(nodeB.authority);
    nodeB.authority.apply = async (id, userId, cmd, options) => {
      if (userId === ADJUDICATION_ACTOR && cmd.kind === 'adjudicationChanged') {
        forwardApplyCount += 1;
      }
      return origApplyB(id, userId, cmd, options);
    };

    try {
      // Scenario 1: Watched former owner A loses ownership to B, worker settles & releases with lost notice.
      const { gameId, white } = await seedGame(pool, FEN_MATE1);
      assert.equal((await nodeA.registry.claim(gameId)).owned, true);
      assert.equal(await nodeA.authority.ensureLoaded(gameId), true);

      const aliceConn = nodeA.connect();
      nodeA.join(aliceConn, gameId, white);
      await waitForCondition('Alice joined on node A', () => aliceConn.sent.some((m) => m.t === 'joined'));

      await nodeA.router.route(gameId, white, { kind: 'move', uci: 'e7e4' });
      assert.deepEqual(nodeA.authority.adjudicatingGames(), [gameId]);
      assert.equal(nodeA.authority.getState(gameId).adjudication, 'proving');

      // Remote takeover by Node B
      await nodeA.registry.release(gameId);
      assert.equal((await nodeB.registry.claim(gameId)).owned, true);
      assert.equal(nodeA.registry.holdsValidLease(gameId), false);
      assert.equal(nodeB.registry.holdsValidLease(gameId), true);

      // Worker settles & releases in Postgres; publish is lost so Node A does not receive notice.
      const worker = new AdjudicationWorker({
        store: adjudicationStore,
        executorId: randomUUID(),
        sliceBudget: 5_000,
        releaseGraceMs: 0,
        now: () => clock.now,
        publish: async () => {},
      });
      clock.now = 2500;
      const pass = await worker.runPass();
      assert.equal(pass.settled, 1);
      assert.equal(pass.released, 1);

      // Pass 1 on Node A forwards once to Node B, updates Alice's room, and clears Node A's stale proving copy.
      assert.equal(await nodeA.resync.runPass(), 0);
      assert.equal(forwardApplyCount, 1);
      assert.deepEqual(nodeA.authority.adjudicatingGames(), []);
      assert.equal(nodeA.authority.has(gameId), false);
      assert.deepEqual(nodeA.gateway.watchedAdjudicatingGames(), []);
      assert.ok(
        aliceConn.sent.some((m) => m.t === 'state' && m.state.ply === 1 && m.state.adjudication === undefined),
        'watched client on former owner must receive released state',
      );
      assert.equal(nodeB.registry.holdsValidLease(gameId), true);

      // Subsequent passes on Node A must produce ZERO further forwards to Node B.
      assert.equal(await nodeA.resync.runPass(), 0);
      assert.equal(await nodeA.resync.runPass(), 0);
      assert.equal(forwardApplyCount, 1, 'former owner must not endlessly forward after remote takeover');

      aliceConn.close();

      // Scenario 2: Unwatched former owner A clears stale proving copy on first forward even while B is still proving.
      const { gameId: game2, white: white2 } = await seedGame(pool, FEN_MATE1);
      assert.equal((await nodeA.registry.claim(game2)).owned, true);
      assert.equal(await nodeA.authority.ensureLoaded(game2), true);
      await nodeA.router.route(game2, white2, { kind: 'move', uci: 'e7e4' });
      assert.deepEqual(nodeA.authority.adjudicatingGames(), [game2]);

      await nodeA.registry.release(game2);
      assert.equal((await nodeB.registry.claim(game2)).owned, true);
      forwardApplyCount = 0;

      assert.equal(await nodeA.resync.runPass(), 0);
      assert.equal(forwardApplyCount, 1);
      assert.deepEqual(nodeA.authority.adjudicatingGames(), []);
      assert.equal(nodeA.authority.has(game2), false);

      assert.equal(await nodeA.resync.runPass(), 0);
      assert.equal(forwardApplyCount, 1, 'unwatched former owner must stop forwarding after first remote confirmation');
    } finally {
      nodeB.authority.apply = origApplyB;
      await nodeA.close();
      await nodeB.close();
      await redis.quit().catch(() => undefined);
    }
  });
});
