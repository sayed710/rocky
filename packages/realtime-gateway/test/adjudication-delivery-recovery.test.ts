/**
 * @packageDocumentation
 * Regressions for Bug 08be28ea-7202-4c8b-b610-27780eb3ccec (Issue #124, ADR-0176):
 * Delivery boundary exception isolation across Room.broadcast, PubSub local delivery,
 * and remote Redis fanout.
 *
 * Verifies that a synchronous throwing local recipient (socket or pubsub subscriber)
 * does not abort fanout to healthy same-room clients, other local subscribers, or
 * remote Redis fanout, does not leak sensitive payload sentinels in diagnostics,
 * and does not corrupt authority sequence or block subsequent commands.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdjudicationJobController,
  Game,
  prepareAuthoritativeCommand,
  type AdjudicationStartedEvent,
  type GameEvent,
  type PreparedOperation,
  type TimeControl,
} from '@chess-platform/game';
import type { Broadcast, EndedBroadcast, MoveBroadcast, ReadyBroadcast, ServerMessage, TokenVerifier } from '../src/protocol';
import { InMemoryConnection } from '../src/transport';
import {
  ADJUDICATION_ACTOR,
  GameAuthority,
  InMemoryEventLog,
  InMemoryPubSub,
  RealtimeGateway,
  RedisPubSub,
  gameChannel,
  type AdjudicationAdmission,
  type EventLog,
  type RedisLike,
} from '../src/index';

const TC: TimeControl = { initialMs: 180_000, incrementMs: 2_000, delayMs: 0, kind: 'increment' };

class FakeRedisBus {
  private readonly subscribers = new Map<string, Set<(channel: string, message: string) => void>>();

  publish(channel: string, message: string): void {
    const subs = this.subscribers.get(channel);
    if (!subs) return;
    for (const cb of [...subs]) cb(channel, message);
  }

  subscribe(channel: string, cb: (channel: string, message: string) => void): void {
    let set = this.subscribers.get(channel);
    if (!set) {
      set = new Set();
      this.subscribers.set(channel, set);
    }
    set.add(cb);
  }

  unsubscribe(channel: string, cb: (channel: string, message: string) => void): void {
    const set = this.subscribers.get(channel);
    if (!set) return;
    set.delete(cb);
    if (set.size === 0) this.subscribers.delete(channel);
  }
}

class FakeRedisClient implements RedisLike {
  private messageListeners: ((channel: string, message: string) => void)[] = [];
  private lifecycleListeners = new Map<'close' | 'ready', Set<() => void>>();
  readonly published: Array<{ readonly channel: string; readonly message: string }> = [];

  constructor(private readonly bus: FakeRedisBus) {}

  publish(channel: string, message: string): number {
    this.published.push({ channel, message });
    this.bus.publish(channel, message);
    return 1;
  }

  subscribe(channel: string): void {
    this.bus.subscribe(channel, (ch, msg) => {
      for (const listener of [...this.messageListeners]) listener(ch, msg);
    });
  }

  unsubscribe(channel: string): void {
    void channel;
  }

  on(event: 'message', listener: (channel: string, message: string) => void): void;
  on(event: 'close' | 'ready', listener: () => void): void;
  on(event: 'message' | 'close' | 'ready', listener: ((channel: string, message: string) => void) | (() => void)): void {
    if (event === 'message') {
      this.messageListeners.push(listener as (channel: string, message: string) => void);
    } else {
      let set = this.lifecycleListeners.get(event);
      if (!set) {
        set = new Set();
        this.lifecycleListeners.set(event, set);
      }
      set.add(listener as () => void);
    }
  }

  off(event: 'message', listener: (channel: string, message: string) => void): void;
  off(event: 'close' | 'ready', listener: () => void): void;
  off(event: 'message' | 'close' | 'ready', listener: ((channel: string, message: string) => void) | (() => void)): void {
    if (event === 'message') {
      this.messageListeners = this.messageListeners.filter((l) => l !== listener);
    } else {
      this.lifecycleListeners.get(event)?.delete(listener as () => void);
    }
  }

  quit(): void {}
}

class StaticTokenVerifier implements TokenVerifier {
  verify(token: string): { readonly userId: string } | null {
    return token.startsWith('token:') ? { userId: token.slice('token:'.length) } : null;
  }
}

class FailingConnection extends InMemoryConnection {
  public armed = false;

  constructor(id: string) {
    super(id);
  }

  override send(msg: ServerMessage): void {
    if (this.armed && (msg.t === 'move' || msg.t === 'state' || msg.t === 'ended')) {
      throw new Error('Simulated synchronous socket transmission failure');
    }
    super.send(msg);
  }
}

async function waitForMessage<T extends ServerMessage['t']>(
  conn: InMemoryConnection,
  type: T,
  timeoutMs = 5000,
): Promise<Extract<ServerMessage, { t: T }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const msg = conn.last(type);
    if (msg) return msg;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`Timed out waiting for message of type ${type}`);
}

function makeMoveBroadcast(gameId: string): MoveBroadcast {
  return {
    stateRevision: 1,
    t: 'move',
    gameId,
    ply: 1,
    uci: 'e2e4',
    san: 'e4',
    by: 'w',
    fenHash: 'hash-sec-test',
    clock: { w: 180_000, b: 180_000 },
    serverTs: 1000,
    legalMoves: {},
  };
}

test('synchronous failing local socket in room does not suppress healthy same-room client or remote Redis fanout', async () => {
  const bus = new FakeRedisBus();
  const localPub = new FakeRedisClient(bus);
  const localSub = new FakeRedisClient(bus);
  const remotePub = new FakeRedisClient(bus);
  const remoteSub = new FakeRedisClient(bus);

  const localPubSub = new RedisPubSub(localPub, localSub, 'local-node');
  const remotePubSub = new RedisPubSub(remotePub, remoteSub, 'remote-node');

  const remoteBroadcasts: Broadcast[] = [];
  const unsubRemote = remotePubSub.subscribe(gameChannel('game-1'), (msg) => {
    remoteBroadcasts.push(msg);
  });
  await remotePubSub.ready(gameChannel('game-1'));

  const eventLog = new InMemoryEventLog();
  const authority = new GameAuthority(localPubSub, () => 1000, eventLog);
  const verifier = new StaticTokenVerifier();
  const gateway = new RealtimeGateway(authority, localPubSub, verifier, () => 1000);

  const whiteId = 'user-white';
  const blackId = 'user-black';

  await authority.createGame({
    gameId: 'game-1',
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  // Client 1: Alice (white player)
  const aliceConn = new InMemoryConnection('conn-alice');
  gateway.handleConnection(aliceConn);
  aliceConn.deliver({ t: 'join', gameId: 'game-1', token: `token:${whiteId}` });
  await waitForMessage(aliceConn, 'joined');

  // Client 2: Bob (black player) - failing socket after arming
  const bobConn = new FailingConnection('conn-bob');
  gateway.handleConnection(bobConn);
  bobConn.deliver({ t: 'join', gameId: 'game-1', token: `token:${blackId}` });
  await waitForMessage(bobConn, 'joined');

  // Client 3: Charlie (healthy spectator in same room)
  const charlieConn = new InMemoryConnection('conn-charlie');
  gateway.handleConnection(charlieConn);
  charlieConn.deliver({ t: 'join', gameId: 'game-1', token: undefined });
  await waitForMessage(charlieConn, 'joined');

  // Local independent subscribers: one failing, one healthy
  let localFailingSubscriberCount = 0;
  const healthyLocalSubscriberBroadcasts: Broadcast[] = [];
  const unsubFailing = localPubSub.subscribe(gameChannel('game-1'), () => {
    localFailingSubscriberCount++;
    throw new Error('Simulated synchronous local pubsub subscriber failure');
  });
  const unsubHealthy = localPubSub.subscribe(gameChannel('game-1'), (msg) => {
    healthyLocalSubscriberBroadcasts.push(msg);
  });

  // Arm the failing socket only AFTER join handshake is completely established
  bobConn.armed = true;

  try {
    // Exercise real public authority.apply after actual joins and assert.doesNotReject
    await assert.doesNotReject(async () => {
      await authority.apply('game-1', whiteId, { kind: 'move', uci: 'e2e4' });
    });

    // 1. Explicit immediate assertion: failing subscriber executed
    assert.equal(localFailingSubscriberCount, 1, 'Failing subscriber must have executed');

    // 2. Explicit immediate assertion: Charlie (healthy spectator in same room) received the move
    const charlieMove = charlieConn.last('move');
    assert.ok(charlieMove !== undefined, 'Healthy spectator in room must receive move broadcast');
    assert.equal(charlieMove?.uci, 'e2e4');
    assert.equal(charlieMove?.ply, 1);

    // 3. Explicit immediate assertion: healthy local pubsub subscriber received the move
    const healthySubMove = healthyLocalSubscriberBroadcasts.find((m) => m.t === 'move');
    assert.ok(healthySubMove !== undefined, 'Healthy local pubsub subscriber must receive move broadcast');

    // 4. Explicit immediate assertion: remote Redis fanout was NOT aborted by local failures
    assert.ok(localPub.published.length > 0, 'RedisLike publish must be called for remote fanout');
    const remoteMove = remoteBroadcasts.find((m) => m.t === 'move');
    assert.ok(remoteMove !== undefined, 'Remote node must receive move broadcast via Redis fanout');
    if (remoteMove && remoteMove.t === 'move') {
      assert.equal(remoteMove.uci, 'e2e4');
    }

    // 5. Subsequent command remains safe and functional
    await assert.doesNotReject(async () => {
      const nextResult = await authority.apply('game-1', blackId, { kind: 'move', uci: 'e7e5' });
      assert.equal(nextResult.events[0]?.type, 'MovePlayed');
    });
    assert.equal(authority.getState('game-1').ply, 2);
  } finally {
    unsubRemote();
    unsubFailing();
    unsubHealthy();
    aliceConn.close();
    bobConn.close();
    charlieConn.close();
    await localPubSub.close();
    await remotePubSub.close();
  }
});

test('adjudication absorbDurable delivery with failing local recipient preserves healthy clients and subsequent commands', async () => {
  const bus = new FakeRedisBus();
  const localPub = new FakeRedisClient(bus);
  const localSub = new FakeRedisClient(bus);
  const remotePub = new FakeRedisClient(bus);
  const remoteSub = new FakeRedisClient(bus);

  const localPubSub = new RedisPubSub(localPub, localSub, 'node-1');
  const remotePubSub = new RedisPubSub(remotePub, remoteSub, 'node-2');

  const remoteBroadcasts: Broadcast[] = [];
  const unsubRemote = remotePubSub.subscribe(gameChannel('game-2'), (msg) => {
    remoteBroadcasts.push(msg);
  });
  await remotePubSub.ready(gameChannel('game-2'));

  const eventLog = new InMemoryEventLog();
  const authority = new GameAuthority(localPubSub, () => 2000, eventLog);
  const verifier = new StaticTokenVerifier();
  const gateway = new RealtimeGateway(authority, localPubSub, verifier, () => 2000);

  const whiteId = 'user-white';
  const blackId = 'user-black';

  await authority.createGame({
    gameId: 'game-2',
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    at: 2000,
  });

  const aliceConn = new InMemoryConnection('conn-alice');
  gateway.handleConnection(aliceConn);
  aliceConn.deliver({ t: 'join', gameId: 'game-2', token: `token:${whiteId}` });
  await waitForMessage(aliceConn, 'joined');

  // Failing local socket in room
  const failingConn = new FailingConnection('conn-failing');
  gateway.handleConnection(failingConn);
  failingConn.deliver({ t: 'join', gameId: 'game-2', token: undefined });
  await waitForMessage(failingConn, 'joined');

  // Healthy local spectator
  const healthyConn = new InMemoryConnection('conn-healthy');
  gateway.handleConnection(healthyConn);
  healthyConn.deliver({ t: 'join', gameId: 'game-2', token: undefined });
  await waitForMessage(healthyConn, 'joined');

  // Arm failing socket after join completion
  failingConn.armed = true;

  // Local independent subscriber to verify local pubsub delivery under absorbDurable
  const healthyLocalBroadcasts: Broadcast[] = [];
  const unsubHealthyLocal = localPubSub.subscribe(gameChannel('game-2'), (msg) => {
    healthyLocalBroadcasts.push(msg);
  });

  // Use real Game domain to produce canonical MovePlayed event with valid clock accounting and head
  const initialLogged = await eventLog.load('game-2');
  const baseGame = Game.fromEvents(initialLogged.map((e) => e.event));
  const moveResult = baseGame.playMove('e2e4', 2100);
  assert.equal(moveResult.events.length, 1);
  assert.equal(moveResult.events[0]?.type, 'MovePlayed');

  // Append canonical events directly to the store
  await eventLog.append('game-2', 0, moveResult.events);

  try {
    // absorbDurable is invoked via ADJUDICATION_ACTOR - exercise public authority.apply with assert.doesNotReject
    await assert.doesNotReject(async () => {
      const result = await authority.apply('game-2', ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' });
      assert.equal(result.events.length, 1);
      assert.equal(result.events[0]?.type, 'MovePlayed');
    });

    // Explicit immediate assertion: Healthy connection received the broadcast from absorbDurable
    const moveMsg = healthyConn.last('move');
    assert.ok(moveMsg !== undefined, 'Healthy spectator in room must receive move broadcast from absorbDurable');
    assert.equal(moveMsg?.uci, 'e2e4');
    assert.equal(moveMsg?.ply, 1);

    // Explicit immediate assertion: Healthy local pubsub subscriber received the broadcast
    const localMove = healthyLocalBroadcasts.find((m) => m.t === 'move');
    assert.ok(localMove !== undefined, 'Healthy local subscriber must receive move broadcast');

    // Explicit immediate assertion: Remote Redis fanout received the broadcast
    const remoteMove = remoteBroadcasts.find((m) => m.t === 'move');
    assert.ok(remoteMove !== undefined, 'Remote node must receive move broadcast via Redis fanout');
    if (remoteMove && remoteMove.t === 'move') {
      assert.equal(remoteMove.uci, 'e2e4');
    }

    // Authority state view is properly updated
    const updatedState = authority.getState('game-2');
    assert.equal(updatedState.ply, 1);

    // Later commands still safe
    await assert.doesNotReject(async () => {
      const nextResult = await authority.apply('game-2', blackId, { kind: 'move', uci: 'e7e5' });
      assert.equal(nextResult.events[0]?.type, 'MovePlayed');
    });
    assert.equal(authority.getState('game-2').ply, 2);
  } finally {
    unsubRemote();
    unsubHealthyLocal();
    aliceConn.close();
    failingConn.close();
    healthyConn.close();
    await localPubSub.close();
    await remotePubSub.close();
  }
});

test('throwing subscriber in InMemoryPubSub and RedisPubSub redacts raw Error, message, and payload sentinel across all console.error arguments', async () => {
  const sentinel = 'SYNTHETIC_SECURITY_SENTINEL_FEN_7k/4Q3/6K1/8/8/8/8/8';

  const bus = new FakeRedisBus();
  const localPub = new FakeRedisClient(bus);
  const localSub = new FakeRedisClient(bus);
  const remotePub = new FakeRedisClient(bus);
  const remoteSub = new FakeRedisClient(bus);

  const redisLocal = new RedisPubSub(localPub, localSub, 'sec-local');
  const redisRemote = new RedisPubSub(remotePub, remoteSub, 'sec-remote');

  const loggedErrors: unknown[][] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  try {
    // 1. InMemoryPubSub throwing subscriber isolation and redaction
    const inMemoryPubSub = new InMemoryPubSub();
    let inMemoryHealthyDelivered = 0;
    inMemoryPubSub.subscribe(gameChannel('sec-game-1'), () => {
      throw new Error(sentinel);
    });
    inMemoryPubSub.subscribe(gameChannel('sec-game-1'), () => {
      inMemoryHealthyDelivered++;
    });

    const msg1 = makeMoveBroadcast('sec-game-1');
    inMemoryPubSub.publish(gameChannel('sec-game-1'), msg1);

    assert.equal(inMemoryHealthyDelivered, 1, 'Healthy InMemory subscriber must receive broadcast despite throwing peer');
    assert.ok(loggedErrors.length >= 1, 'console.error must be called on throwing subscriber');

    let allArgs = loggedErrors.flat().map((arg) => String(arg));
    assert.ok(allArgs.some((arg) => arg.includes('[InMemoryPubSub]')), 'Must include [InMemoryPubSub] tag');
    assert.ok(allArgs.some((arg) => arg.includes('sec-game-1')), 'Must include gameId');
    assert.ok(allArgs.every((arg) => !arg.includes(sentinel)), 'Must NOT leak sentinel across any argument');

    loggedErrors.length = 0;

    // 2. RedisPubSub local throwing subscriber isolation, redaction, and remote fanout preservation
    let redisLocalHealthyDelivered = 0;
    let redisRemoteDelivered = 0;

    redisLocal.subscribe(gameChannel('sec-game-2'), () => {
      throw new Error(sentinel);
    });
    redisLocal.subscribe(gameChannel('sec-game-2'), () => {
      redisLocalHealthyDelivered++;
    });
    redisRemote.subscribe(gameChannel('sec-game-2'), () => {
      redisRemoteDelivered++;
    });
    await redisRemote.ready(gameChannel('sec-game-2'));

    const msg2 = makeMoveBroadcast('sec-game-2');
    redisLocal.publish(gameChannel('sec-game-2'), msg2);

    assert.equal(redisLocalHealthyDelivered, 1, 'Healthy local subscriber must receive broadcast');
    assert.equal(redisRemoteDelivered, 1, 'Remote subscriber must receive broadcast via Redis fanout');
    assert.ok(loggedErrors.length >= 1, 'console.error must be called on throwing local subscriber');

    allArgs = loggedErrors.flat().map((arg) => String(arg));
    assert.ok(allArgs.some((arg) => arg.includes('[RedisPubSub]')), 'Must include [RedisPubSub] tag');
    assert.ok(allArgs.some((arg) => arg.includes('sec-game-2')), 'Must include gameId');
    assert.ok(allArgs.every((arg) => !arg.includes(sentinel)), 'Must NOT leak sentinel across any argument');

    loggedErrors.length = 0;

    // 3. RedisPubSub remote message listener throwing subscriber isolation and redaction
    let remoteHealthyDelivered = 0;
    redisRemote.subscribe(gameChannel('sec-game-3'), () => {
      throw new Error(sentinel);
    });
    redisRemote.subscribe(gameChannel('sec-game-3'), () => {
      remoteHealthyDelivered++;
    });
    await redisRemote.ready(gameChannel('sec-game-3'));

    const msg3 = makeMoveBroadcast('sec-game-3');
    redisLocal.publish(gameChannel('sec-game-3'), msg3);

    assert.equal(remoteHealthyDelivered, 1, 'Healthy remote subscriber must receive broadcast');
    assert.ok(loggedErrors.length >= 1, 'console.error must be called on throwing remote subscriber');

    allArgs = loggedErrors.flat().map((arg) => String(arg));
    assert.ok(allArgs.some((arg) => arg.includes('[RedisPubSub]')), 'Must include [RedisPubSub] tag');
    assert.ok(allArgs.some((arg) => arg.includes('sec-game-3')), 'Must include gameId');
    assert.ok(allArgs.every((arg) => !arg.includes(sentinel)), 'Must NOT leak sentinel across any argument');
  } finally {
    console.error = origError;
    await redisLocal.close();
    await redisRemote.close();
  }
});

const FEN_MATE1 = '7k/4Q3/6K1/8/8/8/8/8 w - - 0 1';

function startedFor(op: PreparedOperation): AdjudicationStartedEvent {
  return {
    type: 'AdjudicationStarted',
    gameId: op.gameId,
    operationId: op.operationId,
    baseRevision: op.baseRevision,
    at: op.at,
    rulesVersion: op.rulesVersion,
    prepared: op,
    ...(op.clockPolicy ? { clockPolicy: op.clockPolicy } : {}),
  };
}

class FakeAdmission implements AdjudicationAdmission {
  readonly rulesVersion = 'rocky-adjudication@1';
  readonly clockPolicy = 'observed-release-v1' as const;
  constructor(private readonly log: EventLog) {}
  async start(params: Parameters<AdjudicationAdmission['start']>[0]): Promise<{ status: 'started' | 'noop' }> {
    const logged = await this.log.load(params.gameId);
    const game = Game.fromEvents(logged.map((e) => e.event));
    let op: PreparedOperation;
    if ('prepared' in params) {
      op = params.prepared;
    } else {
      const adm = prepareAuthoritativeCommand(game, params.command, params.context);
      if (adm.kind === 'noop') return { status: 'noop' };
      op = adm.operation;
    }
    await this.log.append(params.gameId, logged.length - 1, [startedFor(op)]);
    return { status: 'started' };
  }
}

async function settleAndRelease(log: EventLog, gameId: string, at: number, releaseAt: number): Promise<void> {
  const logged = await log.load(gameId);
  const game = Game.fromEvents(logged.map((e) => e.event));
  const pending = game.adjudication;
  if (!pending) throw new Error('No pending adjudication to settle');
  const ctrl = new AdjudicationJobController();
  ctrl.createJob(pending.prepared, game);
  while (ctrl.getJob(pending.operationId)!.status === 'active') {
    ctrl.stepJob(pending.operationId, 1000);
  }
  const settled = ctrl.settleJob(game, pending.operationId, at);
  await log.append(gameId, logged.length - 1, settled.batch);
  const released = settled.game.prepareClockRelease({ releaseRequestId: `stop:${pending.operationId}`, at: releaseAt });
  await log.append(gameId, logged.length - 1 + settled.batch.length, [released.event]);
}

test('authority takeover reload consumes durable suffix and delivers missed broadcasts and state to watched room client, followed by idempotent adjudicationChanged and reload repeat', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const admission = new FakeAdmission(store);
  const authority = new GameAuthority(pubsub, () => 1000, store, { adjudication: admission });
  const verifier = new StaticTokenVerifier();
  const gateway = new RealtimeGateway(authority, pubsub, verifier, () => 1000);

  const gameId = 'reload-suffix-delivery-1';
  const whiteId = 'user-white';
  const blackId = 'user-black';

  await authority.createGame({
    gameId,
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    initialFen: FEN_MATE1,
    at: 1000,
  });

  // Client connects and joins the room at sequence 0
  const bobConn = new InMemoryConnection('conn-bob');
  gateway.handleConnection(bobConn);
  bobConn.deliver({ t: 'join', gameId, token: `token:${blackId}` });
  await waitForMessage(bobConn, 'joined');

  assert.equal(authority.getState(gameId).stateRevision, 0);
  assert.equal(bobConn.sent.some((m) => m.t === 'move'), false);

  // White plays move under adjudication; authority becomes proving
  const admitRes = await authority.apply(gameId, whiteId, { kind: 'move', uci: 'e7e4' });
  assert.equal(admitRes.events[0]?.type, 'AdjudicationStarted');
  assert.equal(authority.getState(gameId).adjudication, 'proving');

  // External worker settles and releases the move directly in the durable log
  await settleAndRelease(store, gameId, 1100, 1200);

  try {
    // 1. Takeover reload consumes suffix from the durable log
    const reloaded = await authority.reloadFromLog(gameId);
    assert.equal(reloaded, true);

    // Authority state is updated: no longer adjudicating
    assert.equal(authority.getState(gameId).adjudication, undefined);
    assert.equal(authority.getState(gameId).ply, 1);

    // Watched client Bob receives the missed move broadcast and the updated state
    const moveMsg = bobConn.last('move');
    assert.ok(moveMsg !== undefined, 'Bob must receive missed move broadcast upon takeover reload');
    assert.equal(moveMsg?.uci, 'e7e4');
    assert.equal(moveMsg?.ply, 1);

    const stateMsg = bobConn.last('state');
    assert.ok(stateMsg !== undefined, 'Bob must receive updated state upon takeover reload');
    assert.equal(stateMsg?.state.ply, 1);

    const initialMoveCount = bobConn.sent.filter((m) => m.t === 'move').length;
    assert.equal(initialMoveCount, 1, 'Exactly one move broadcast must be received');

    // 2. Subsequent adjudicationChanged sees empty suffix (already consumed by reload)
    await assert.doesNotReject(async () => {
      const applyResult = await authority.apply(gameId, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' });
      assert.equal(applyResult.events.length, 0, 'No new durable events absorbed');
      assert.equal(applyResult.broadcasts.length, 0, 'No duplicate broadcasts produced');
    });

    // Bob still has exactly 1 move broadcast (no duplicate emitted by adjudicationChanged)
    assert.equal(
      bobConn.sent.filter((m) => m.t === 'move').length,
      1,
      'No duplicate move broadcast on empty-suffix adjudicationChanged',
    );

    // 3. Idempotent repeat: a second reload on unchanged head does NOT duplicate broadcasts
    const secondReload = await authority.reloadFromLog(gameId);
    assert.equal(secondReload, true);
    assert.equal(
      bobConn.sent.filter((m) => m.t === 'move').length,
      1,
      'No duplicate move broadcast on second idempotent reload',
    );
  } finally {
    bobConn.close();
  }
});

test('authority takeover reload for prior-normal resident delivers missed broadcasts and state when durable suffix contains adjudication transition', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 1000, store);
  const verifier = new StaticTokenVerifier();
  const gateway = new RealtimeGateway(authority, pubsub, verifier, () => 1000);

  const gameId = 'reload-prior-normal-adjudication-1';
  const whiteId = 'user-white';
  const blackId = 'user-black';

  await authority.createGame({
    gameId,
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    initialFen: FEN_MATE1,
    at: 1000,
  });

  // Client connects and joins the room at sequence 0
  const bobConn = new InMemoryConnection('conn-bob');
  gateway.handleConnection(bobConn);
  bobConn.deliver({ t: 'join', gameId, token: `token:${blackId}` });
  await waitForMessage(bobConn, 'joined');

  // Authority cache is resident and NORMAL (not proving, not stopped)
  assert.equal(authority.getState(gameId).stateRevision, 0);
  assert.equal(authority.getState(gameId).adjudication, undefined);
  assert.equal(bobConn.sent.some((m) => m.t === 'move'), false);

  // External writer commits an entire adjudication workflow directly to store:
  // 1) AdjudicationStarted for move e7e4
  const initialLogged = await store.load(gameId);
  const baseGame = Game.fromEvents(initialLogged.map((e) => e.event));
  const adm = prepareAuthoritativeCommand(baseGame, { kind: 'move', uci: 'e7e4' }, {
    color: 'w',
    at: 1100,
    rulesVersion: 'rocky-adjudication@1',
    clockPolicy: 'observed-release-v1',
    operationId: 'op-ext-1',
  });
  assert.equal(adm.kind, 'prepared');
  await store.append(gameId, 0, [startedFor(adm.operation)]);

  // 2) Settle and release the move directly in the durable store
  await settleAndRelease(store, gameId, 1200, 1300);

  try {
    // Takeover reload: prior resident was NORMAL, but newly validated suffix contains adjudication workflow
    const reloaded = await authority.reloadFromLog(gameId);
    assert.equal(reloaded, true);

    // Authority state is updated: no longer adjudicating, ply advanced
    assert.equal(authority.getState(gameId).adjudication, undefined);
    assert.equal(authority.getState(gameId).ply, 1);

    // Watched client Bob receives the missed move broadcast and the updated state
    const moveMsg = bobConn.last('move');
    assert.ok(moveMsg !== undefined, 'Bob must receive missed move broadcast upon takeover reload');
    assert.equal(moveMsg?.uci, 'e7e4');
    assert.equal(moveMsg?.ply, 1);

    const stateMsg = bobConn.last('state');
    assert.ok(stateMsg !== undefined, 'Bob must receive updated state upon takeover reload');
    assert.equal(stateMsg?.state.ply, 1);

    const initialMoveCount = bobConn.sent.filter((m) => m.t === 'move').length;
    assert.equal(initialMoveCount, 1, 'Exactly one move broadcast must be received');

    // Subsequent adjudicationChanged sees empty suffix and emits 0 duplicate broadcasts
    await assert.doesNotReject(async () => {
      const applyResult = await authority.apply(gameId, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' });
      assert.equal(applyResult.events.length, 0);
      assert.equal(applyResult.broadcasts.length, 0);
    });
    assert.equal(bobConn.sent.filter((m) => m.t === 'move').length, 1);

    // Idempotent repeat: a second reload on unchanged head does NOT duplicate broadcasts
    const secondReload = await authority.reloadFromLog(gameId);
    assert.equal(secondReload, true);
    assert.equal(bobConn.sent.filter((m) => m.t === 'move').length, 1);
  } finally {
    bobConn.close();
  }
});

test('ordinary game reload without adjudication does NOT publish broadcasts to room channel', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 1000, store);
  const gameId = 'ordinary-reload-no-broadcast-1';

  await authority.createGame({
    gameId,
    players: { white: 'alice', black: 'bob' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  const publishedBroadcasts: Broadcast[] = [];
  const unsub = pubsub.subscribe(gameChannel(gameId), (msg) => {
    publishedBroadcasts.push(msg);
  });

  // External node appends move directly to store (e.g., losing append sequence race)
  const initialLogged = await store.load(gameId);
  const baseGame = Game.fromEvents(initialLogged.map((e) => e.event));
  const moveResult = baseGame.playMove('e2e4', 1100);
  await store.append(gameId, 0, moveResult.events);

  try {
    // Authority reloads: since prior copy was NOT adjudicating, zero broadcasts are published
    const reloaded = await authority.reloadFromLog(gameId);
    assert.equal(reloaded, true);
    assert.equal(authority.getState(gameId).ply, 1);
    assert.equal(publishedBroadcasts.length, 0, 'Ordinary reload must not publish broadcasts to room channel');
  } finally {
    unsub();
  }
});

test('authority reloadFromLog honors eviction lifecycle race and aborts publication if slot is disposed during load', async () => {
  const innerStore = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();

  let enteredLoad!: () => void;
  let releaseLoad!: () => void;
  const loadEntered = new Promise<void>((r) => { enteredLoad = r; });
  const loadGate = new Promise<void>((r) => { releaseLoad = r; });

  let pauseLoad = false;
  const interceptingStore: EventLog = {
    load: async (gameId: string, signal?: AbortSignal) => {
      if (pauseLoad) {
        enteredLoad();
        await loadGate;
      }
      return innerStore.load(gameId, signal);
    },
    append: (gameId, expectedSeq, events, signal) => innerStore.append(gameId, expectedSeq, events, signal),
    exists: (gameId, signal) => innerStore.exists(gameId, signal),
    head: (gameId, signal) => innerStore.head(gameId, signal),
  };

  const authority = new GameAuthority(pubsub, () => 1000, interceptingStore);
  const gameId = 'race-evict-reload-1';

  await authority.createGame({
    gameId,
    players: { white: 'alice', black: 'bob' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  // Track any publications to the game channel
  const publishedBroadcasts: Broadcast[] = [];
  const unsub = pubsub.subscribe(gameChannel(gameId), (msg) => {
    publishedBroadcasts.push(msg);
  });

  // Append move directly to inner store so log head is advanced
  const initialLogged = await innerStore.load(gameId);
  const baseGame = Game.fromEvents(initialLogged.map((e) => e.event));
  const moveResult = baseGame.playMove('e2e4', 1100);
  await innerStore.append(gameId, 0, moveResult.events);

  try {
    // Start reload with paused load
    pauseLoad = true;
    const reloadP = authority.reloadFromLog(gameId);
    await loadEntered;

    // While load is paused in I/O, evict the game
    authority.evict(gameId);

    // Resume load
    releaseLoad();
    const result = await reloadP;

    // Reload must acknowledge invalidation (returns false)
    assert.equal(result, false, 'Reload must return false when slot is evicted during load');

    // Crucial lifecycle race protection: ZERO broadcasts published for evicted slot
    assert.equal(
      publishedBroadcasts.length,
      0,
      'No broadcasts may be published to pubsub when slot is evicted during reload',
    );
  } finally {
    unsub();
  }
});

test('evicted game slot is cleanly revived upon subsequent ensureLoaded or reload', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 1000, store);
  const gameId = 'evict-revive-lifecycle-1';

  await authority.createGame({
    gameId,
    players: { white: 'alice', black: 'bob' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  assert.equal(authority.has(gameId), true);

  // Evict game from hot cache
  authority.evict(gameId);

  // Subsequent ensureLoaded must revive slot (revive = true clears slot.dispose)
  const revived = await authority.ensureLoaded(gameId);
  assert.equal(revived, true, 'ensureLoaded must revive evicted slot from durable log');
  assert.equal(authority.has(gameId), true, 'authority must now have fresh resident copy');

  // Commands can be executed on revived slot
  await assert.doesNotReject(async () => {
    const moveRes = await authority.apply(gameId, 'alice', { kind: 'move', uci: 'e2e4' });
    assert.equal(moveRes.events[0]?.type, 'MovePlayed');
  });
  assert.equal(authority.getState(gameId).ply, 1);
});

test('gateway localGameIds accurately tracks rooms and clears upon disconnect', async () => {
  const pubsub = new InMemoryPubSub();
  const eventLog = new InMemoryEventLog();
  const authority = new GameAuthority(pubsub, () => 1000, eventLog);
  const verifier = new StaticTokenVerifier();
  const gateway = new RealtimeGateway(authority, pubsub, verifier, () => 1000);

  const whiteId = 'user-white';
  const blackId = 'user-black';

  await authority.createGame({
    gameId: 'game-local-1',
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  assert.equal(gateway.localGameIds().size, 0);

  const conn1 = new InMemoryConnection('conn-1');
  gateway.handleConnection(conn1);
  conn1.deliver({ t: 'join', gameId: 'game-local-1', token: `token:${whiteId}` });
  await waitForMessage(conn1, 'joined');

  // Active room is present in localGameIds
  assert.equal(gateway.localGameIds().has('game-local-1'), true);
  assert.equal(gateway.localGameIds().size, 1);

  // Disconnect removes game from localGameIds
  conn1.close();
  assert.equal(gateway.localGameIds().has('game-local-1'), false);
  assert.equal(gateway.localGameIds().size, 0);
});

test('gateway sendStateToRoom delivers state to local room and deduplicates by stateRevision', async () => {
  const pubsub = new InMemoryPubSub();
  const eventLog = new InMemoryEventLog();
  const authority = new GameAuthority(pubsub, () => 1000, eventLog);
  const verifier = new StaticTokenVerifier();
  const gateway = new RealtimeGateway(authority, pubsub, verifier, () => 1000);

  const whiteId = 'user-white';
  const blackId = 'user-black';
  const gameId = 'game-state-delivery-1';

  await authority.createGame({
    gameId,
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  const conn1 = new InMemoryConnection('conn-1');
  gateway.handleConnection(conn1);
  conn1.deliver({ t: 'join', gameId, token: `token:${whiteId}` });
  await waitForMessage(conn1, 'joined');

  // Move played on authority to advance state revision
  const moveRes = await authority.apply(gameId, whiteId, { kind: 'move', uci: 'e2e4' });
  assert.equal(moveRes.state.stateRevision, 1);

  // Deliver authoritative state via sendStateToRoom
  gateway.sendStateToRoom(gameId, moveRes.state);

  const stateMsgs = conn1.sent.filter((m) => m.t === 'state');
  assert.equal(stateMsgs.length, 1);
  if (stateMsgs[0] && stateMsgs[0].t === 'state') {
    assert.equal(stateMsgs[0].state.ply, 1);
    assert.equal(stateMsgs[0].state.stateRevision, 1);
  }

  // Repeated call with same revision must be deduplicated
  gateway.sendStateToRoom(gameId, moveRes.state);
  const stateMsgsAfter = conn1.sent.filter((m) => m.t === 'state');
  assert.equal(stateMsgsAfter.length, 1, 'Repeated sendStateToRoom with same revision must not duplicate message');

  conn1.close();
});

test('authority takeover reload does not re-send already-delivered live move to connected room client while delivering newer unseen move and authoritative state', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const admission = new FakeAdmission(store);
  const authority = new GameAuthority(pubsub, () => 1000, store, { adjudication: admission });
  const verifier = new StaticTokenVerifier();
  const gateway = new RealtimeGateway(authority, pubsub, verifier, () => 1000);

  const gameId = 'takeover-move-dedup-1';
  const whiteId = 'user-white';
  const blackId = 'user-black';

  await authority.createGame({
    gameId,
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  // Client Bob connects and joins at revision 0 (authority resident is at seq 0)
  const bobConn = new InMemoryConnection('conn-bob');
  gateway.handleConnection(bobConn);
  bobConn.deliver({ t: 'join', gameId, token: `token:${blackId}` });
  await waitForMessage(bobConn, 'joined');
  assert.equal(authority.getState(gameId).stateRevision, 0);

  // Simulate previous owner committing move 1 (e2e4, ply 1) to durable store and publishing live MOVE over pubsub,
  // while this node's resident authority remains stale at seq 0.
  const logged0 = await store.load(gameId);
  const game0 = Game.fromEvents(logged0.map((e) => e.event));
  const move1Res = game0.playMove('e2e4', 1050);
  await store.append(gameId, 0, move1Res.events);

  // Previous owner publishes the committed move 1 broadcast to the channel; Bob receives it live
  pubsub.publish(gameChannel(gameId), {
    t: 'move',
    gameId,
    stateRevision: 1,
    ply: 1,
    uci: 'e2e4',
    san: 'e4',
    by: 'w',
    fenHash: 'hash-1',
    clock: { w: 182_000, b: 180_000 },
    serverTs: 1050,
    legalMoves: {},
  });

  assert.equal(bobConn.sent.filter((m) => m.t === 'move').length, 1, 'Bob received live move 1 from previous owner');

  // Now move 2 (e7e5, ply 2) is committed via adjudication in the durable store while still unseen by Bob
  const logged1 = await store.load(gameId);
  const game1 = Game.fromEvents(logged1.map((e) => e.event));
  const adm2 = prepareAuthoritativeCommand(game1, { kind: 'move', uci: 'e7e5' }, {
    color: 'b',
    at: 1100,
    rulesVersion: 'rocky-adjudication@1',
    clockPolicy: 'observed-release-v1',
    operationId: 'op-move-2',
  });
  assert.equal(adm2.kind, 'prepared');
  await store.append(gameId, 1, [startedFor(adm2.operation)]);
  await settleAndRelease(store, gameId, 1200, 1300);

  try {
    // Takeover reload on this node: resident was stale at seq 0, durable log now has ply 1 (already seen) and ply 2 (unseen)
    const reloaded = await authority.reloadFromLog(gameId);
    assert.equal(reloaded, true);
    assert.equal(authority.getState(gameId).ply, 2);

    const moves = bobConn.sent.filter((m): m is MoveBroadcast => m.t === 'move');
    assert.deepEqual(
      moves.map((m) => ({ ply: m.ply, uci: m.uci })),
      [
        { ply: 1, uci: 'e2e4' },
        { ply: 2, uci: 'e7e5' },
      ],
      'Already-delivered move (ply 1) must be deduplicated on takeover while unseen move (ply 2) is delivered once',
    );

    const states = bobConn.sent.filter((m) => m.t === 'state');
    assert.equal(states.length, 1, 'Authoritative state on takeover must still be delivered');
    if (states[0]?.t === 'state') {
      assert.equal(states[0].state.ply, 2);
    }
  } finally {
    bobConn.close();
  }
});

test('pending join flushes duplicate newer STATE revisions once while preserving same-revision MOVE and distinct STATE order', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 1000, store);
  const gateway = new RealtimeGateway(authority, pubsub, new StaticTokenVerifier(), () => 1000);
  const gameId = 'pending-join-state-dedup-1';

  await authority.createGame({
    gameId,
    players: { white: 'user-white', black: 'user-black' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  const origReadRecovery = authority.readRecovery.bind(authority);
  let snapshotEntered!: () => void;
  let releaseSnapshot!: () => void;
  const entered = new Promise<void>((r) => { snapshotEntered = r; });
  const gate = new Promise<void>((r) => { releaseSnapshot = r; });
  authority.readRecovery = async (gId, fromPly) => {
    const res = await origReadRecovery(gId, fromPly);
    snapshotEntered();
    await gate;
    return res;
  };

  const specConn = new InMemoryConnection('conn-spec');
  gateway.handleConnection(specConn);
  try {
    specConn.deliver({ t: 'join', gameId, token: undefined });
    await entered;

    const move1 = await authority.apply(gameId, 'user-white', { kind: 'move', uci: 'e2e4' });
    pubsub.publish(gameChannel(gameId), { t: 'state', gameId, state: move1.state });
    gateway.sendStateToRoom(gameId, move1.state);
    const stateRev2 = { ...move1.state, stateRevision: 2 };
    pubsub.publish(gameChannel(gameId), { t: 'state', gameId, state: stateRev2 });
    gateway.sendStateToRoom(gameId, stateRev2);

    releaseSnapshot();
    await waitForMessage(specConn, 'presence');

    const moves = specConn.sent.filter((m): m is MoveBroadcast => m.t === 'move');
    assert.equal(moves.length, 1);
    assert.equal(moves[0]?.stateRevision, 1);

    const stateRevs = specConn.sent.filter((m) => m.t === 'state').map((m) => m.state.stateRevision);
    assert.deepEqual(stateRevs, [1, 2]);
  } finally {
    releaseSnapshot();
    specConn.close();
  }
});

test('authority takeover reload does not replay already-delivered ready and ended frames while preserving unseen frames and distinct ready actors', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const admission = new FakeAdmission(store);
  const authority = new GameAuthority(pubsub, () => 1000, store, { adjudication: admission });
  const gateway = new RealtimeGateway(authority, pubsub, new StaticTokenVerifier(), () => 1000);

  const gameId = 'takeover-ready-ended-dedup-1';
  const whiteId = 'user-white';
  const blackId = 'user-black';

  await authority.createGame({
    gameId,
    players: { white: whiteId, black: blackId },
    timeControl: TC,
    rated: false,
    source: 'seek',
    noShowAfterMs: 60_000,
    at: 1000,
  });

  // Spectator joins at revision 0 while authority resident is at seq 0
  const specConn = new InMemoryConnection('conn-spec');
  gateway.handleConnection(specConn);
  specConn.deliver({ t: 'join', gameId, token: undefined });
  await waitForMessage(specConn, 'joined');
  assert.equal(authority.getState(gameId).stateRevision, 0);

  // Previous owner commits white ready (seq 1), black ready (seq 2), move 1 (seq 3), and resignation (seq 4)
  const logged0 = await store.load(gameId);
  let g = Game.fromEvents(logged0.map((e) => e.event));
  const readyW = g.markReady('w', 1010);
  await store.append(gameId, 0, readyW.events);
  g = readyW.game;
  const readyB = g.markReady('b', 1020);
  await store.append(gameId, 1, readyB.events);
  g = readyB.game;
  const move1 = g.playMove('e2e4', 1030);
  await store.append(gameId, 2, move1.events);
  g = move1.game;
  const admResign = prepareAuthoritativeCommand(g, { kind: 'resign' }, {
    color: 'w',
    at: 1040,
    rulesVersion: 'rocky-adjudication@1',
    clockPolicy: 'observed-release-v1',
    operationId: 'op-resign-1',
  });
  assert.equal(admResign.kind, 'prepared');
  await store.append(gameId, 3, [startedFor(admResign.operation)]);
  {
    const loggedBeforeSettle = await store.load(gameId);
    const gBeforeSettle = Game.fromEvents(loggedBeforeSettle.map((e) => e.event));
    const pending = gBeforeSettle.adjudication!;
    const ctrl = new AdjudicationJobController();
    ctrl.createJob(pending.prepared, gBeforeSettle);
    while (ctrl.getJob(pending.operationId)!.status === 'active') {
      ctrl.stepJob(pending.operationId, 1000);
    }
    const settled = ctrl.settleJob(gBeforeSettle, pending.operationId, 1050);
    await store.append(gameId, loggedBeforeSettle.length - 1, settled.batch);
  }

  // Simulate live broadcasts already delivered to the room for white ready (rev 1), black ready (rev 2), and ended (rev 6)
  // while move 1 (rev 3) was missed by this node.
  const fullLog = await store.load(gameId);
  const endedEntry = fullLog.find((e) => e.event.type === 'GameEnded');
  assert.ok(endedEntry, 'GameEnded must exist in durable log');

  pubsub.publish(gameChannel(gameId), {
    t: 'ready',
    gameId,
    stateRevision: 1,
    ready: { w: true, b: false },
    serverTs: 1010,
  });
  pubsub.publish(gameChannel(gameId), {
    t: 'ready',
    gameId,
    stateRevision: 2,
    ready: { w: true, b: true },
    serverTs: 1020,
  });
  pubsub.publish(gameChannel(gameId), {
    t: 'ended',
    gameId,
    stateRevision: endedEntry.seq,
    result: '0-1',
    termination: 'resignation',
    winner: 'b',
    serverTs: 1050,
  });

  try {
    const reloaded = await authority.reloadFromLog(gameId);
    assert.equal(reloaded, true);

    const readyMsgs = specConn.sent.filter((m): m is ReadyBroadcast => m.t === 'ready');
    assert.deepEqual(
      readyMsgs.map((m) => ({ rev: m.stateRevision, ready: m.ready })),
      [
        { rev: 1, ready: { w: true, b: false } },
        { rev: 2, ready: { w: true, b: true } },
      ],
      'Already-delivered ready frames for both seats must not be replayed on takeover',
    );

    const endedMsgs = specConn.sent.filter((m): m is EndedBroadcast => m.t === 'ended');
    assert.equal(endedMsgs.length, 1, 'Already-delivered ended frame must not be replayed on takeover');
    assert.equal(endedMsgs[0]?.stateRevision, endedEntry.seq);

    const moveMsgs = specConn.sent.filter((m): m is MoveBroadcast => m.t === 'move');
    assert.equal(moveMsgs.length, 1, 'Unseen move in gap must still fan out on takeover');
    assert.equal(moveMsgs[0]?.ply, 1);

    const stateMsgs = specConn.sent.filter((m) => m.t === 'state');
    assert.equal(stateMsgs.length, 1, 'Authoritative state frame on takeover must still be delivered');
  } finally {
    specConn.close();
  }
});

test('gateway dedup keeps distinct ready actors, different message kinds sharing revision, and legacy frames without stateRevision', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 1000, store);
  const gateway = new RealtimeGateway(authority, pubsub, new StaticTokenVerifier(), () => 1000);
  const gameId = 'shared-rev-and-legacy-dedup-1';

  await authority.createGame({
    gameId,
    players: { white: 'user-white', black: 'user-black' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  const conn = new InMemoryConnection('conn-1');
  gateway.handleConnection(conn);
  conn.deliver({ t: 'join', gameId, token: undefined });
  await waitForMessage(conn, 'joined');

  try {
    // 1. Distinct ready actors sharing the same stateRevision (1) must both pass, while duplicate is dropped
    const readyWhite: ReadyBroadcast = { t: 'ready', gameId, stateRevision: 1, ready: { w: true, b: false }, serverTs: 1001 };
    const readyBlack: ReadyBroadcast = { t: 'ready', gameId, stateRevision: 1, ready: { w: false, b: true }, serverTs: 1002 };
    pubsub.publish(gameChannel(gameId), readyWhite);
    pubsub.publish(gameChannel(gameId), readyBlack);
    pubsub.publish(gameChannel(gameId), readyWhite);

    assert.equal(conn.all('ready').length, 2, 'Distinct ready actors sharing revision must both be delivered');

    // 2. Different message kinds sharing stateRevision (1): ready + move + ended + state all delivered once each
    const moveAtRev1: MoveBroadcast = {
      t: 'move',
      gameId,
      stateRevision: 1,
      ply: 1,
      uci: 'e2e4',
      san: 'e4',
      by: 'w',
      fenHash: 'hash-1',
      clock: { w: 180_000, b: 180_000 },
      serverTs: 1003,
      legalMoves: {},
    };
    const endedAtRev1: EndedBroadcast = {
      t: 'ended',
      gameId,
      stateRevision: 1,
      result: '1-0',
      termination: 'resignation',
      winner: 'w',
      serverTs: 1004,
    };
    const baseState = authority.getState(gameId);
    const stateAtRev1: Broadcast = { t: 'state', gameId, state: { ...baseState, stateRevision: 1 } };

    pubsub.publish(gameChannel(gameId), moveAtRev1);
    pubsub.publish(gameChannel(gameId), moveAtRev1);
    pubsub.publish(gameChannel(gameId), endedAtRev1);
    pubsub.publish(gameChannel(gameId), endedAtRev1);
    pubsub.publish(gameChannel(gameId), stateAtRev1);
    pubsub.publish(gameChannel(gameId), stateAtRev1);

    assert.equal(conn.all('move').length, 1);
    assert.equal(conn.all('ended').length, 1);
    assert.equal(conn.all('state').length, 1);

    // 3. Legacy frames lacking stateRevision: distinct actors/plies pass, exact duplicates are dropped
    const legacyMove = {
      t: 'move' as const,
      gameId,
      ply: 2,
      uci: 'e7e5',
      san: 'e5',
      by: 'b' as const,
      fenHash: 'hash-2',
      clock: { w: 180_000, b: 180_000 },
      serverTs: 1005,
      legalMoves: {},
    } as unknown as Broadcast;
    const legacyReady = {
      t: 'ready' as const,
      gameId,
      ready: { w: true, b: true },
      serverTs: 1006,
    } as unknown as Broadcast;

    pubsub.publish(gameChannel(gameId), legacyMove);
    pubsub.publish(gameChannel(gameId), legacyMove);
    pubsub.publish(gameChannel(gameId), legacyReady);
    pubsub.publish(gameChannel(gameId), legacyReady);

    assert.equal(conn.all('move').length, 2, 'Legacy move delivered once and duplicate dropped');
    assert.equal(conn.all('ready').length, 3, 'Legacy ready delivered once and duplicate dropped');
  } finally {
    conn.close();
  }
});

test('joining clients receive replayed moves, ready, and ended frames once during pending join and across post-join takeover, preserving state order', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const admission = new FakeAdmission(store);
  const authority = new GameAuthority(pubsub, () => 1000, store, { adjudication: admission });
  const gateway = new RealtimeGateway(authority, pubsub, new StaticTokenVerifier(), () => 1000);
  const gameId = 'join-replay-dedup-1';

  await authority.createGame({
    gameId,
    players: { white: 'user-white', black: 'user-black' },
    timeControl: TC,
    rated: false,
    source: 'seek',
    noShowAfterMs: 60_000,
    at: 1000,
  });

  // Gate readRecovery so snapshot is captured at rev 0 before moves/ready arrive
  const origReadRecovery = authority.readRecovery.bind(authority);
  let gateActive = true;
  let enteredCount = 0;
  const waiters: Array<() => void> = [];
  let releaseAll!: () => void;
  const releaseGate = new Promise<void>((r) => { releaseAll = r; });

  authority.readRecovery = async (gId, fromPly) => {
    const res = await origReadRecovery(gId, fromPly);
    if (gateActive) {
      enteredCount++;
      waiters.shift()?.();
      await releaseGate;
    }
    return res;
  };
  const awaitNextRecovery = () => new Promise<void>((resolve) => {
    if (enteredCount > 0) {
      enteredCount--;
      resolve();
    } else {
      waiters.push(resolve);
    }
  });

  // Two concurrent cold joiners (no room exists yet)
  const cold1 = new InMemoryConnection('cold-1');
  const cold2 = new InMemoryConnection('cold-2');
  gateway.handleConnection(cold1);
  gateway.handleConnection(cold2);

  try {
    cold1.deliver({ t: 'join', gameId, token: undefined });
    await awaitNextRecovery();
    cold2.deliver({ t: 'join', gameId, token: undefined });
    await awaitNextRecovery();

    // Commit white ready (rev 1), black ready (rev 2), and move 1 (rev 3) in durable store while authority resident is still at rev 0
    const logged0 = await store.load(gameId);
    let g = Game.fromEvents(logged0.map((e) => e.event));
    const readyW = g.markReady('w', 1010);
    await store.append(gameId, 0, readyW.events);
    g = readyW.game;
    const readyB = g.markReady('b', 1015);
    await store.append(gameId, 1, readyB.events);
    g = readyB.game;
    const move1 = g.playMove('e2e4', 1020);
    await store.append(gameId, 2, move1.events);

    const readyWhiteBroadcast: ReadyBroadcast = { t: 'ready', gameId, stateRevision: 1, ready: { w: true, b: false }, serverTs: 1010 };
    const readyBlackBroadcast: ReadyBroadcast = { t: 'ready', gameId, stateRevision: 2, ready: { w: true, b: true }, serverTs: 1015 };
    const moveBroadcast: MoveBroadcast = {
      t: 'move',
      gameId,
      stateRevision: 3,
      ply: 1,
      uci: 'e2e4',
      san: 'e4',
      by: 'w',
      fenHash: 'hash-e4',
      clock: { w: 182_000, b: 180_000 },
      serverTs: 1020,
      legalMoves: {},
    };
    const stateRev3 = { ...authority.getState(gameId), stateRevision: 3, ply: 1 };
    const staleStateRev2 = { ...authority.getState(gameId), stateRevision: 2, ply: 0 };

    // Publish live AND replay duplicate into pending join buffers, plus newer state (rev 3) followed by stale state (rev 2)
    pubsub.publish(gameChannel(gameId), readyWhiteBroadcast);
    pubsub.publish(gameChannel(gameId), readyWhiteBroadcast);
    pubsub.publish(gameChannel(gameId), readyBlackBroadcast);
    pubsub.publish(gameChannel(gameId), readyBlackBroadcast);
    pubsub.publish(gameChannel(gameId), moveBroadcast);
    pubsub.publish(gameChannel(gameId), moveBroadcast);
    pubsub.publish(gameChannel(gameId), { t: 'state', gameId, state: stateRev3 });
    pubsub.publish(gameChannel(gameId), { t: 'state', gameId, state: staleStateRev2 });

    // Release pending joins (completeJoin flushes buffers and creates the room)
    gateActive = false;
    releaseAll();
    await waitForMessage(cold1, 'presence');
    await waitForMessage(cold2, 'presence');

    for (const [label, conn] of [['cold1', cold1], ['cold2', cold2]] as const) {
      assert.equal(conn.all('ready').length, 2, `${label} must receive each ready frame once`);
      assert.equal(conn.all('move').length, 1, `${label} must receive replayed move once`);
      assert.deepEqual(
        conn.all('state').map((s) => s.state.stateRevision),
        [3],
        `${label} must receive state rev 3 and drop stale state rev 2`,
      );
    }

    // Now an adjudication settles move 2 (e7e5, ply 2) and authority takeover reloads from log,
    // replaying ready (rev 1, rev 2), move 1 (rev 3), and unseen move 2!
    const logged1 = await store.load(gameId);
    const g1 = Game.fromEvents(logged1.map((e) => e.event));
    const adm2 = prepareAuthoritativeCommand(g1, { kind: 'move', uci: 'e7e5' }, {
      color: 'b',
      at: 1030,
      rulesVersion: 'rocky-adjudication@1',
      clockPolicy: 'observed-release-v1',
      operationId: 'op-move-2-join',
    });
    assert.equal(adm2.kind, 'prepared');
    await store.append(gameId, 3, [startedFor(adm2.operation)]);
    await settleAndRelease(store, gameId, 1040, 1050);

    await authority.reloadFromLog(gameId);

    for (const [label, conn] of [['cold1', cold1], ['cold2', cold2]] as const) {
      assert.equal(conn.all('ready').length, 2, `${label} must not get duplicate ready after post-join takeover`);
      assert.deepEqual(
        conn.all('move').map((m) => m.ply),
        [1, 2],
        `${label} must keep ply 1 once and receive unseen ply 2 once after post-join takeover`,
      );
    }

    // Hot join on existing room must also receive current snapshot without duplicate replayed moves
    const hot = new InMemoryConnection('hot-3');
    gateway.handleConnection(hot);
    try {
      hot.deliver({ t: 'join', gameId, token: undefined });
      await waitForMessage(hot, 'joined');
      assert.equal(hot.last('joined')?.state.ply, 2);
      assert.equal(hot.all('move').length, 0);
    } finally {
      hot.close();
    }
  } finally {
    releaseAll();
    cold1.close();
    cold2.close();
  }
});

test('pubsub logs sanitized error categories for local/remote subscriber crashes and subscribe/unsubscribe failures without leaking secrets or stacks', async () => {
  const sentinel = 'SECRET_PUBSUB_SENTINEL_7k/4Q3/6K1/8/8/8/8/8';
  const bus = new FakeRedisBus();
  const localPub = new FakeRedisClient(bus);
  const localSub = new FakeRedisClient(bus);
  const remotePub = new FakeRedisClient(bus);
  const remoteSub = new FakeRedisClient(bus);

  // Inject deterministic subscribe/unsubscribe rejections carrying secret payloads and forged stack/name/code
  let failSub = false;
  let failUnsub = false;
  let subErr: unknown = new Error(sentinel);
  let unsubErr: unknown = new Error(sentinel);

  const origSub = localSub.subscribe.bind(localSub);
  localSub.subscribe = (channel: string): Promise<void> => {
    if (failSub) return Promise.reject(subErr);
    origSub(channel);
    return Promise.resolve();
  };
  localSub.unsubscribe = (_channel: string): Promise<void> => {
    if (failUnsub) return Promise.reject(unsubErr);
    return Promise.resolve();
  };

  const redisLocal = new RedisPubSub(localPub, localSub, 'diag-local');
  const redisRemote = new RedisPubSub(remotePub, remoteSub, 'diag-remote');
  const inMemory = new InMemoryPubSub();

  const loggedErrors: unknown[][] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  try {
    // 1. InMemoryPubSub subscriber TypeError with secret message & forged stack
    const typeErr = new TypeError(`boom ${sentinel}`);
    typeErr.stack = `TypeError: boom ${sentinel}\n    at forged (${sentinel}.js:1:1)`;
    inMemory.subscribe(gameChannel('diag-1'), () => {
      throw typeErr;
    });
    inMemory.publish(gameChannel('diag-1'), makeMoveBroadcast('diag-1'));

    assert.equal(loggedErrors.length, 1);
    assert.equal(loggedErrors[0]!.length, 1);
    assert.match(String(loggedErrors[0]![0]), /\[InMemoryPubSub\] Subscriber threw on channel: game:diag-1 \(cause: TypeError\)/);
    assert.equal(JSON.stringify(loggedErrors).includes(sentinel), false);
    loggedErrors.length = 0;

    // 2. RedisPubSub local subscriber RangeError & remote subscriber Error with forged metadata
    const rangeErr = new RangeError(`local ${sentinel}`);
    rangeErr.stack = `forged ${sentinel}`;
    const untrustedRemoteErr = Object.assign(new Error(`remote ${sentinel}`), {
      name: `Evil_${sentinel}`,
      code: `CUSTOM_${sentinel}`,
    });
    untrustedRemoteErr.stack = `forged ${sentinel}`;

    const unsubLocal = redisLocal.subscribe(gameChannel('diag-2'), () => {
      throw rangeErr;
    });
    const unsubRemote = redisRemote.subscribe(gameChannel('diag-2'), () => {
      throw untrustedRemoteErr;
    });
    await redisRemote.ready(gameChannel('diag-2'));

    redisLocal.publish(gameChannel('diag-2'), makeMoveBroadcast('diag-2'));
    await new Promise((r) => setImmediate(r));

    const localLog = loggedErrors.map((a) => String(a[0])).find((s) => s.includes('Local subscriber threw'));
    const remoteLog = loggedErrors.map((a) => String(a[0])).find((s) => s.includes('Remote subscriber threw'));
    assert.ok(localLog, 'Local subscriber crash must be logged');
    assert.match(localLog, /channel: game:diag-2 \(cause: RangeError\)/);
    assert.ok(remoteLog, 'Remote subscriber crash must be logged');
    assert.match(remoteLog, /channel: game:diag-2 \(cause: unknown\)/);
    assert.equal(JSON.stringify(loggedErrors).includes(sentinel), false);
    assert.equal(JSON.stringify(loggedErrors).includes('Evil_'), false);
    assert.equal(JSON.stringify(loggedErrors).includes('CUSTOM_'), false);

    unsubLocal();
    unsubRemote();
    loggedErrors.length = 0;

    // 3. RedisPubSub subscribe & unsubscribe failures preserve safe allow-listed code (ECONNREFUSED) and redact secrets
    failSub = true;
    failUnsub = true;
    subErr = Object.assign(new Error(`sub fail ${sentinel}`), { code: 'ECONNREFUSED' });
    (subErr as Error).stack = `forged ${sentinel}`;
    unsubErr = Object.assign(new Error(`unsub fail ${sentinel}`), { code: 'NR_CLOSED' });
    (unsubErr as Error).stack = `forged ${sentinel}`;

    const unsubDiag = redisLocal.subscribe(gameChannel('diag-3'), () => {});
    await new Promise((r) => setImmediate(r));
    unsubDiag();
    await new Promise((r) => setImmediate(r));

    const subLog = loggedErrors.map((a) => String(a[0])).find((s) => s.includes('Subscribe failed'));
    const unsubLog = loggedErrors.map((a) => String(a[0])).find((s) => s.includes('Unsubscribe failed'));
    assert.ok(subLog, 'Subscribe failure must be logged');
    assert.match(subLog, /channel: game:diag-3 \(cause: ECONNREFUSED\)/);
    assert.ok(unsubLog, 'Unsubscribe failure must be logged');
    assert.match(unsubLog, /channel: game:diag-3 \(cause: NR_CLOSED\)/);
    assert.equal(JSON.stringify(loggedErrors).includes(sentinel), false);
  } finally {
    console.error = origError;
    await redisLocal.close();
    await redisRemote.close();
  }
});

test('stamped moves upgrade legacy room frames and take precedence during join', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const authority = new GameAuthority(pubsub, () => 1000, store);
  const gateway = new RealtimeGateway(authority, pubsub, new StaticTokenVerifier(), () => 1000);
  const gameId = 'mixed-legacy-rev-move-1';

  await authority.createGame({
    gameId,
    players: { white: 'user-white', black: 'user-black' },
    timeControl: TC,
    rated: false,
    at: 1000,
  });

  // 1. Live room: legacy (no stateRevision) followed by revisioned replay, and revisioned followed by legacy replay
  const roomConn = new InMemoryConnection('room-conn');
  gateway.handleConnection(roomConn);
  roomConn.deliver({ t: 'join', gameId, token: undefined });
  await waitForMessage(roomConn, 'joined');

  const legacyPly1 = {
    t: 'move' as const,
    gameId,
    ply: 1,
    uci: 'e2e4',
    san: 'e4',
    by: 'w' as const,
    fenHash: 'hash-1',
    clock: { w: 180_000, b: 180_000 },
    serverTs: 1010,
    legalMoves: {},
  } as unknown as Broadcast;
  const revPly1: MoveBroadcast = {
    t: 'move',
    gameId,
    stateRevision: 1,
    ply: 1,
    uci: 'e2e4',
    san: 'e4',
    by: 'w',
    fenHash: 'hash-1',
    clock: { w: 180_000, b: 180_000 },
    serverTs: 1010,
    legalMoves: {},
  };
  const revPly2: MoveBroadcast = {
    t: 'move',
    gameId,
    stateRevision: 2,
    ply: 2,
    uci: 'e7e5',
    san: 'e5',
    by: 'b',
    fenHash: 'hash-2',
    clock: { w: 180_000, b: 180_000 },
    serverTs: 1020,
    legalMoves: {},
  };
  const legacyPly2 = {
    t: 'move' as const,
    gameId,
    ply: 2,
    uci: 'e7e5',
    san: 'e5',
    by: 'b' as const,
    fenHash: 'hash-2',
    clock: { w: 180_000, b: 180_000 },
    serverTs: 1020,
    legalMoves: {},
  } as unknown as Broadcast;

  pubsub.publish(gameChannel(gameId), legacyPly1);
  pubsub.publish(gameChannel(gameId), revPly1);
  pubsub.publish(gameChannel(gameId), revPly2);
  pubsub.publish(gameChannel(gameId), legacyPly2);
  pubsub.publish(gameChannel(gameId), revPly1);
  pubsub.publish(gameChannel(gameId), legacyPly1);

  assert.deepEqual(
    roomConn.all('move').map((m) => [m.ply, m.stateRevision]),
    [[1, undefined], [1, 1], [2, 2]],
    'Live clients must receive one stamped upgrade even when legacy arrived first',
  );

  // 2. Join buffer: legacy move followed by revisioned replay during gated readRecovery
  const origReadRecovery = authority.readRecovery.bind(authority);
  let entered!: () => void;
  let release!: () => void;
  const enteredP = new Promise<void>((r) => { entered = r; });
  const gateP = new Promise<void>((r) => { release = r; });
  authority.readRecovery = async (gId, fromPly) => {
    const res = await origReadRecovery(gId, fromPly);
    entered();
    await gateP;
    return res;
  };

  const joiner = new InMemoryConnection('joiner-mixed');
  gateway.handleConnection(joiner);
  try {
    joiner.deliver({ t: 'join', gameId, token: undefined });
    await enteredP;

    const legacyPly3 = {
      t: 'move' as const,
      gameId,
      ply: 3,
      uci: 'g1f3',
      san: 'Nf3',
      by: 'w' as const,
      fenHash: 'hash-3',
      clock: { w: 180_000, b: 180_000 },
      serverTs: 1030,
      legalMoves: {},
    } as unknown as Broadcast;
    const revPly3: MoveBroadcast = {
      t: 'move',
      gameId,
      stateRevision: 3,
      ply: 3,
      uci: 'g1f3',
      san: 'Nf3',
      by: 'w',
      fenHash: 'hash-3',
      clock: { w: 180_000, b: 180_000 },
      serverTs: 1030,
      legalMoves: {},
    };

    pubsub.publish(gameChannel(gameId), legacyPly3);
    pubsub.publish(gameChannel(gameId), revPly3);

    authority.readRecovery = origReadRecovery;
    release();
    await waitForMessage(joiner, 'presence');

    const joinerMoves = joiner.all('move').filter((m) => m.ply === 3);
    assert.equal(joinerMoves.length, 1, 'Join buffer flush must deduplicate same ply across legacy and revisioned forms');
    assert.equal(joinerMoves[0]?.stateRevision, revPly3.stateRevision);
  } finally {
    authority.readRecovery = origReadRecovery;
    release();
    roomConn.close();
    joiner.close();
  }
});

test('join flush and joined snapshot do not suppress room delivery to an existing peer while keeping flushed frames deduped for the joiner', async () => {
  const store = new InMemoryEventLog();
  const pubsub = new InMemoryPubSub();
  const admission = new FakeAdmission(store);
  const authority = new GameAuthority(pubsub, () => 1000, store, { adjudication: admission });
  const gateway = new RealtimeGateway(authority, pubsub, new StaticTokenVerifier(), () => 1000);
  const gameId = 'join-flush-existing-peer-1';

  await authority.createGame({
    gameId,
    players: { white: 'user-white', black: 'user-black' },
    timeControl: TC,
    rated: false,
    source: 'seek',
    noShowAfterMs: 60_000,
    at: 1000,
  });

  // Gate joiner B's readRecovery at rev 0 before any room exists
  const origReadRecovery = authority.readRecovery.bind(authority);
  let bSnapshotEntered!: () => void;
  let releaseB!: () => void;
  const bEntered = new Promise<void>((r) => { bSnapshotEntered = r; });
  const bGate = new Promise<void>((r) => { releaseB = r; });
  let gateForB = true;
  let returnRev0ForA = false;

  authority.readRecovery = async (gId, fromPly) => {
    if (gateForB) {
      gateForB = false;
      const res = await origReadRecovery(gId, fromPly);
      bSnapshotEntered();
      await bGate;
      return res;
    }
    if (returnRev0ForA) {
      returnRev0ForA = false;
      return { state: authority.getState(gId), missed: [] };
    }
    return origReadRecovery(gId, fromPly);
  };

  const peerA = new InMemoryConnection('peer-a');
  const joinerB = new InMemoryConnection('joiner-b');
  const joinerC = new InMemoryConnection('joiner-c');
  gateway.handleConnection(peerA);
  gateway.handleConnection(joinerB);
  gateway.handleConnection(joinerC);

  try {
    // 1. B starts join (snapshot at rev 0, buffer open; no room exists yet)
    joinerB.deliver({ t: 'join', gameId, token: undefined });
    await bEntered;

    // 2. Durable ready (rev 1) and move 1 via adjudication (rev 2..4) commit and publish while only B's buffer is subscribed
    const logged0 = await store.load(gameId);
    let g = Game.fromEvents(logged0.map((e) => e.event));
    const readyW = g.markReady('w', 1010);
    await store.append(gameId, 0, readyW.events);
    g = readyW.game;
    const readyB = g.markReady('b', 1015);
    await store.append(gameId, 1, readyB.events);
    g = readyB.game;
    const move1 = g.playMove('e2e4', 1020);
    await store.append(gameId, 2, move1.events);

    const readyBroadcast: ReadyBroadcast = { t: 'ready', gameId, stateRevision: 1, ready: { w: true, b: false }, serverTs: 1010 };
    const moveBroadcast: MoveBroadcast = {
      t: 'move',
      gameId,
      stateRevision: 3,
      ply: 1,
      uci: 'e2e4',
      san: 'e4',
      by: 'w',
      fenHash: 'hash-e4',
      clock: { w: 182_000, b: 180_000 },
      serverTs: 1020,
      legalMoves: {},
    };
    const stateRev3 = { ...authority.getState(gameId), stateRevision: 3, ply: 1 };

    pubsub.publish(gameChannel(gameId), readyBroadcast);
    pubsub.publish(gameChannel(gameId), moveBroadcast);
    pubsub.publish(gameChannel(gameId), { t: 'state', gameId, state: stateRev3 });

    // 3. Existing peer A joins at stale rev 0 AFTER those publishes, entering roomEntry without having seen them
    returnRev0ForA = true;
    peerA.deliver({ t: 'join', gameId, token: undefined });
    await waitForMessage(peerA, 'joined');
    assert.equal(peerA.all('ready').length, 0);
    assert.equal(peerA.all('move').length, 0);
    assert.equal(peerA.all('state').length, 0);

    // 4. Release B: B flushes ready, move 1, and state(rev 3) to B only (must NOT mark room-global seen/lastFullStateRevision)
    releaseB();
    await waitForMessage(joinerB, 'presence');
    assert.equal(joinerB.all('ready').length, 1);
    assert.equal(joinerB.all('move').length, 1);
    assert.equal(joinerB.all('state').length, 1);

    // 5. Joiner C joins cleanly getting joined at rev 3 (state known only through join)
    joinerC.deliver({ t: 'join', gameId, token: undefined });
    await waitForMessage(joinerC, 'joined');
    assert.equal(joinerC.last('joined')?.state.stateRevision, 3);

    // 6. Now room receives ready(rev 1), move 1(rev 3), and state(rev 3) (e.g. takeover/resync replay)
    pubsub.publish(gameChannel(gameId), readyBroadcast);
    pubsub.publish(gameChannel(gameId), moveBroadcast);
    pubsub.publish(gameChannel(gameId), { t: 'state', gameId, state: stateRev3 });

    // Existing peer A MUST receive all three frames (not suppressed by B's flush or C's joined snapshot)
    assert.equal(peerA.all('ready').length, 1, 'Existing peer A must receive ready');
    assert.equal(peerA.all('move').length, 1, 'Existing peer A must receive move');
    assert.equal(peerA.all('state').length, 1, 'Existing peer A must receive state');

    // Joiner B MUST NOT receive duplicates of frames already flushed during its join
    assert.equal(joinerB.all('ready').length, 1, 'Joiner B must not receive duplicate ready');
    assert.equal(joinerB.all('move').length, 1, 'Joiner B must not receive duplicate move');
    assert.equal(joinerB.all('state').length, 1, 'Joiner B must not receive duplicate state');

    // 7. A second replay is dropped at room-level for everyone
    pubsub.publish(gameChannel(gameId), readyBroadcast);
    pubsub.publish(gameChannel(gameId), moveBroadcast);
    pubsub.publish(gameChannel(gameId), { t: 'state', gameId, state: stateRev3 });

    assert.equal(peerA.all('ready').length, 1);
    assert.equal(peerA.all('move').length, 1);
    assert.equal(peerA.all('state').length, 1);
    assert.equal(joinerB.all('ready').length, 1);
    assert.equal(joinerB.all('move').length, 1);
    assert.equal(joinerB.all('state').length, 1);
  } finally {
    authority.readRecovery = origReadRecovery;
    releaseB();
    peerA.close();
    joinerB.close();
    joinerC.close();
  }
});
