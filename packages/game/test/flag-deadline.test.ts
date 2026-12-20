/**
 * The in-play flag deadline (ADR-0149): `flagDeadline` is the first instant `hasFlagged` holds, the
 * game exposes it only once a move has started the clock, and `timeoutDue` records exactly the ending
 * `claimFlag` does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Position, type Variant } from '@chess-platform/core';
import { canMate, canMateV1, forcedDeadPosition } from '../src/game';
import { Game, flagDeadline, hasFlagged, initClock, type GameEvent, type TimeControl } from '../src';

const T0 = 1_700_000_000_000;
const SUDDEN: TimeControl = { kind: 'sudden_death', initialMs: 60_000, incrementMs: 0, delayMs: 0 };
const FISCHER: TimeControl = { kind: 'increment', initialMs: 60_000, incrementMs: 2_000, delayMs: 0 };
const DELAY: TimeControl = { kind: 'delay', initialMs: 60_000, incrementMs: 0, delayMs: 5_000 };
const UNLIMITED: TimeControl = { kind: 'unlimited', initialMs: 0, incrementMs: 0, delayMs: 0 };

function play(game: Game, uci: string, at: number): Game {
  return game.playMove(uci, at).game;
}

function create(tc: TimeControl, opts: { source?: 'seek'; variant?: Variant; fen?: string } = {}): Game {
  let game = Game.create({
    gameId: 'g', timeControl: tc, players: { white: 'w', black: 'b' }, at: T0,
    ...(opts.variant ? { variant: opts.variant } : {}),
    ...(opts.fen ? { initialFen: opts.fen } : {}),
    ...(opts.source ? { source: opts.source, noShowAfterMs: 60_000 } : {}),
  }).game;
  if (opts.source) {
    game = game.markReady('w', T0).game;
    game = game.markReady('b', T0).game;
  }
  return game;
}

test('daily flags from acceptance without a first move, even after replay', () => {
  const day = 86_400_000;
  const created = Game.create({
    gameId: 'daily', at: T0, players: { white: 'w', black: 'b' },
    timeControl: { kind: 'daily', initialMs: day, incrementMs: 0, delayMs: 0 },
  });
  const game = Game.fromEvents(created.events);
  assert.equal(game.flagDeadline, T0 + day);
  assert.equal(game.timeoutDue(T0 + day - 1), false);
  assert.equal(game.timeoutDue(T0 + day), true);
  assert.deepEqual(game.claimFlag(T0 + day).events, [
    { type: 'GameEnded', at: T0 + day, termination: 'timeout', result: '0-1', winner: 'b' },
  ]);
  const moved = game.playMove('e2e4', T0 + day - 1).game;
  assert.equal(moved.flagDeadline, T0 + 2 * day - 1);
  assert.equal(moved.timeoutDue(T0 + day), false);
});

for (const clock of [SUDDEN,FISCHER,DELAY]) {
  test(`${clock.kind}: mate on halfmove 100 outranks the draw only before the deadline`, async () => {
    const start = create(clock, { fen:'6k1/8/6K1/5Q2/8/8/8/8 b - - 98 1' });
    const game = start.playMove('g8h8', T0+1000).game;
    const deadline = game.flagDeadline;
    assert.ok(deadline !== null);
    const mate = game.playMove('f5f8',deadline-1).game.status;
    assert.ok(mate.over);
    assert.equal(mate.termination,'checkmate');
    assert.equal(mate.winner,'w');
    // Black only has a king. The expired move cannot be played or earn an increment.
    const expected = [{ type:'GameEnded', at:deadline, termination:'insufficient_material', winner:null, result:'1/2-1/2' }];
    assert.deepEqual(game.playMove('f5f8',deadline).events,expected);
    assert.deepEqual(game.claimFlag(deadline).events,expected);
    assert.deepEqual((await game.claimFlagAsync(deadline,async()=>{})).events,expected);
  });
}

test('flagDeadline is the first instant hasFlagged holds, for every clock kind and remaining time', () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % n;
  };
  for (const tc of [SUDDEN, FISCHER, DELAY]) {
    for (let i = 0; i < 500; i += 1) {
      const tsa = T0 + rand(1_000_000);
      const remaining = rand(4) === 0 ? 0 : rand(600_000) + 1;
      const clock = { remaining: { w: remaining, b: 10 }, turnStartedAt: tsa };
      const deadline = flagDeadline(clock, 'w', tc)!;
      assert.equal(hasFlagged(clock, 'w', deadline, tc), true, `${tc.kind} flags at ${deadline}`);
      if (deadline > tsa) assert.equal(hasFlagged(clock, 'w', deadline - 1, tc), false, `${tc.kind} not before`);
    }
  }
  assert.equal(flagDeadline(initClock(SUDDEN, null), 'w', SUDDEN), null, 'no anchor, no deadline');
  assert.equal(flagDeadline(initClock(UNLIMITED, T0), 'w', UNLIMITED), null, 'unlimited never flags');
});

test('sudden death: the first move starts the opponent at its own remaining time', () => {
  const game = play(create(SUDDEN), 'e2e4', T0 + 1_000);
  // Black's clock runs from White's move with its full minute.
  assert.equal(game.flagDeadline, T0 + 1_000 + 60_000);
  assert.equal(game.timeoutDue(T0 + 60_999), false);
  assert.equal(game.timeoutDue(T0 + 61_000), true);
});

test('Fischer increment: the deadline after a move includes the increment the mover earned', () => {
  let game = play(create(FISCHER), 'e2e4', T0 + 1_000); // White: 60 000 - 1 000 + 2 000 = 61 000
  game = play(game, 'e7e5', T0 + 11_000); // Black spends 10 000 of 60 000, earns 2 000: 52 000
  assert.deepEqual(game.snapshot().clock.remaining, { w: 61_000, b: 52_000 });
  assert.equal(game.flagDeadline, T0 + 11_000 + 61_000, 'White to move, from Black\'s move');
  game = play(game, 'g1f3', T0 + 21_000); // White spends 10 000: 61 000 - 10 000 + 2 000
  assert.equal(game.flagDeadline, T0 + 21_000 + 52_000, 'the next deadline replaces the previous one');
});

test('delay: nothing is charged within the delay, so the deadline is later by exactly the delay', () => {
  let game = play(create(DELAY), 'e2e4', T0 + 1_000);
  assert.equal(game.flagDeadline, T0 + 1_000 + 5_000 + 60_000);
  game = play(game, 'e7e5', T0 + 1_000 + 3_000); // within the delay: Black keeps all 60 000
  assert.equal(game.snapshot().clock.remaining.b, 60_000);
  assert.equal(game.flagDeadline, T0 + 4_000 + 5_000 + game.snapshot().clock.remaining.w);
  assert.equal(game.timeoutDue(game.flagDeadline! - 1), false);
  assert.equal(game.timeoutDue(game.flagDeadline!), true);
});

test('a sourced game has no deadline before its first move, and the first move anchors the clock', () => {
  const ready = create(SUDDEN, { source: 'seek' });
  assert.equal(ready.flagDeadline, null);
  assert.equal(ready.timeoutDue(T0 + 10_000_000), false, 'no in-play flag before the first move');
  const moved = play(ready, 'e2e4', T0 + 30_000);
  assert.equal(moved.snapshot().clock.remaining.w, 60_000, 'the first move consumed no time');
  assert.equal(moved.flagDeadline, T0 + 30_000 + 60_000);
});

test('a game without a source is out of scope until its first move, then flags like any other', () => {
  const fresh = create(SUDDEN);
  assert.equal(fresh.flagDeadline, null);
  assert.equal(fresh.timeoutDue(T0 + 10_000_000), false, 'the original lifecycle is untouched');
  assert.equal(play(fresh, 'e2e4', T0 + 5_000).flagDeadline, T0 + 5_000 + 60_000);
});

test('unlimited games and ended games never have a deadline', () => {
  const unlimited = play(create(UNLIMITED), 'e2e4', T0 + 5_000);
  assert.equal(unlimited.flagDeadline, null);
  assert.equal(unlimited.timeoutDue(Number.MAX_SAFE_INTEGER), false);
  const resigned = play(create(SUDDEN), 'e2e4', T0).resign('b', T0 + 1).game;
  assert.equal(resigned.flagDeadline, null);
  assert.equal(resigned.timeoutDue(T0 + 10_000_000), false);
});

test('a move one millisecond before the deadline is played; at the deadline the timeout wins', () => {
  const game = play(create(SUDDEN), 'e2e4', T0);
  const deadline = game.flagDeadline!;
  const early = game.playMove('e7e5', deadline - 1);
  assert.equal(early.events[0]!.type, 'MovePlayed');
  assert.equal(early.game.status.over, false);
  const late = game.playMove('e7e5', deadline);
  assert.deepEqual(late.events, [{ type: 'GameEnded', result: '1-0', termination: 'timeout', winner: 'w', at: deadline }]);
});

for (const [name, fen, first, reply, winner] of [
  ['closed graph despite g5', 'Bb2kb2/bKp1p1p1/1pP1P1P1/1P6/p5P1/P7/8/8 b - - 0 1', 'e8d8', 'g4g5', null],
  ['boxed king with only pawn pushes', '1k6/1P5p/BP3p2/1P6/8/8/5P1P/6K1 w - - 0 1', 'g1g2', 'f6f5', null],
  ['boxed king with colors reversed', '6k1/5p1p/8/8/1p6/bp3P2/1p5P/1K6 b - - 0 1', 'g8g7', 'f3f4', null],
  ['h-pawn can break through', '8/1p1k1p1p/pPp1pPpP/P1P1P1P1/5K2/8/7P/8 w - - 1 2', 'f4e4', 'd7d8', 'w'],
  ['two knights can mate with help', '4k3/8/8/8/8/8/8/1N2K1N1 w - - 0 1', 'b1c3', 'e8d8', 'w'],
] as const) {
  test(`FIDE flag boundary: ${name}`, () => {
    const game = play(create(SUDDEN, { fen }), first, T0 + 200);
    const at = T0 + 60_200;
    assert.equal(game.flagDeadline, at);
    assert.equal(game.timeoutDue(at - 1), false);
    assert.equal(game.playMove(reply, at - 1).events[0]!.type, 'MovePlayed');
    assert.equal(game.timeoutDue(at), true);
    const expected = [{
      type: 'GameEnded', at, winner, result: winner ? '1-0' : '1/2-1/2',
      termination: winner ? 'timeout' : 'insufficient_material',
    }];
    assert.deepEqual(game.claimFlag(at).events, expected);
    assert.deepEqual(game.playMove(reply, at).events, expected);
    assert.deepEqual(game.playMove(reply, at + 1).events, [{ ...expected[0], at: at + 1 }]);
  });
}

for (const [fen, move] of [
  ['2b1k3/8/8/1p1p1p1p/1P1P1P1P/8/8/2B1K3 w - - 0 1', 'e1d1'],
  ['8/1p1k1p1p/pPp1pPpP/P1P1P1P1/5K2/8/P7/8 w - - 1 2', 'f4e4'],
] as const) {
  test(`static dead wall takes precedence over the clock: ${move}`, () => {
    const created = Game.create({ gameId: 'wall', timeControl: SUDDEN, initialFen: fen,
      players: { white: 'w', black: 'b' }, at: T0 });
    const ending = { type: 'GameEnded', result: '1/2-1/2', termination: 'insufficient_material', winner: null };
    assert.deepEqual(created.events[1], { ...ending, at: T0 });
    assert.equal(created.game.flagDeadline, null);
    const historical = Game.fromEvents([created.event]);
    assert.equal(historical.status.over, false);
    assert.deepEqual(historical.playMove(move, T0 + 200).events, [{ ...ending, at: T0 + 200 }]);
    const ongoing = Game.fromEvents([created.event, {
      type: 'MovePlayed', ply: 1, by: 'w', uci: move, san: move === 'e1d1' ? 'Kd1' : 'Ke4',
      at: T0 + 200, moveTimeMs: 0, remaining: { w: 60_000, b: 60_000 },
    }]);
    const at = T0 + 60_200;
    assert.equal(ongoing.flagDeadline, at);
    assert.deepEqual(ongoing.claimFlag(at).events, [{ ...ending, at }]);
    assert.deepEqual(ongoing.playMove('d7d8', at).events, [{ ...ending, at }]);
  });
}

test('forced stalemate ends play before a flag can be claimed, including resumed games', async () => {
  const created = Game.create({ gameId: 'forced-stalemate', timeControl: SUDDEN,
    initialFen: 'knK5/8/1P2n3/8/8/8/8/8 w - - 0 1', players: { white: 'w', black: 'b' }, at: T0 });
  const draw = { type: 'GameEnded', result: '1/2-1/2', termination: 'insufficient_material', winner: null };
  assert.deepEqual(created.events[1], { ...draw, at: T0 });
  assert.equal(created.game.flagDeadline, null);
  const before = create(SUDDEN, { fen: 'knK5/8/1P6/6n1/8/8/8/8 b - - 0 1' });
  const reached = before.playMove('g5e6', T0 + 200);
  assert.deepEqual(reached.events[1], { ...draw, at: T0 + 200 });
  const legacy = before.withEvents([reached.events[0]!]);
  const at = T0 + 60_200;
  assert.equal(legacy.flagDeadline, at);
  assert.deepEqual(legacy.claimFlag(at).events, [{ ...draw, at }]);
  assert.deepEqual((await legacy.claimFlagAsync(at, async () => {})).events, [{ ...draw, at }]);
  const resumed = Game.fromEvents([created.event]);
  assert.equal(resumed.status.over, false);
  assert.deepEqual(resumed.playMove('b6b7', T0 + 200).events, [{ ...draw, at: T0 + 200 }]);
});

for (const variant of ['standard','chess960'] as const) {
  for (const [fen, winner, moves] of [
    ['8/8/8/8/8/2k5/n7/Kn6 w - - 0 2','b',['a1a2','a1b1']],
    ['kN6/N7/2K5/8/8/8/8/8 b - - 0 2','w',['a8a7','a8b8']],
  ] as const) {
    test(variant+' every legal capture leaves a lone knight for '+winner, () => {
      const root=Position.fromFen(fen,variant);
      assert.deepEqual(root.legalMoves().map(m=>root.toUci(m)).sort(),moves);
      for(const m of root.legalMoves()){
        assert.deepEqual(root.play(m).status(),{over:true,reason:'insufficient_material'});
      }
      assert.equal(forcedDeadPosition(root),true);
      assert.equal(canMate(fen,winner,variant),false);
      // Chess960 creation requires a numbered start, not an arbitrary FEN.
      if(variant==='chess960')return;
      const created=Game.create({gameId:'two-captures',variant,initialFen:fen,timeControl:SUDDEN,
        players:{white:'w',black:'b'},at:T0});
      assert.equal(created.game.status.over,true);
      assert.equal(created.game.flagDeadline,null);
    });
  }
}

test('a single live capture among two prevents a premature draw',()=>{
  const fen='8/8/8/8/8/2k5/r7/Kn6 w - - 0 2';
  const root=Position.fromFen(fen);
  assert.deepEqual(root.legalMoves().map(m=>root.toUci(m)).sort(),['a1a2','a1b1']);
  assert.equal(root.play('a1a2').status().over,true);
  assert.equal(root.play('a1b1').status().over,false);
  assert.equal(forcedDeadPosition(root),false);
  assert.equal(canMate(fen,'b','standard'),true);
  assert.equal(create(SUDDEN,{fen}).status.over,false);
});

test('a quiet escape keeps two knights live until the king closes the last square',async()=>{
  const fen='8/8/8/8/2k5/8/n7/Kn6 w - - 0 1';
  const live=create(SUDDEN,{fen});
  assert.equal(live.status.over,false);
  assert.equal(live.playMove('a1b2',T0+100).game.status.over,false);
  const before=create(SUDDEN,{fen:fen.replace(' w ',' b ')});
  const reached=before.playMove('c4c3',T0+200);
  const draw={type:'GameEnded',result:'1/2-1/2',termination:'insufficient_material',winner:null};
  assert.deepEqual(reached.events[1],{...draw,at:T0+200});
  const legacy=before.withEvents([reached.events[0]!]);
  const at=T0+60200;
  assert.deepEqual(legacy.claimFlag(at).events,[{...draw,at}]);
  assert.deepEqual((await legacy.claimFlagAsync(at,async()=>{})).events,[{...draw,at}]);
});

test('an alternative king escape prevents a premature stalemate draw', () => {
  const game = create(SUDDEN, { fen: 'knK5/8/1P6/6n1/8/8/8/8 w - - 0 1' });
  assert.equal(game.status.over, false);
  assert.equal(game.playMove('c8c7', T0 + 200).game.status.over, false);
});

test('taking the last rook seals the wall and stops the clock on the capture', () => {
  const start = create(SUDDEN, { fen: '2b1k3/8/8/1p1p1p1p/1r1P1P1P/P7/8/2B1K3 w - - 0 1' });
  const { game, events } = start.playMove('a3b4', T0 + 200);
  assert.deepEqual(events.map(e => e.type), ['MovePlayed', 'GameEnded']);
  assert.deepEqual(events[1], { type: 'GameEnded', result: '1/2-1/2', termination: 'insufficient_material',
    winner: null, at: T0 + 200 });
  assert.equal(game.flagDeadline, null);
  assert.equal(game.timeoutDue(T0 + 60_200), false);
});

test('observed-release-v1 keeps its historical unresolved fallback for either side', () => {
  const fen = 'Bb1k1b2/bKp1p1p1/1pP1P1P1/1P6/p5P1/P7/8/8 w - - 1 2';
  for (const color of ['w', 'b'] as const) {
    assert.equal(canMateV1(fen, color, 'standard'), true);
    assert.equal(canMate(fen, color), false);
  }
});

test('timeout on insufficient mating material is a draw, exactly as claimFlag records it, in every variant', () => {
  // White (to move after Black's reply) flags; Black has only a king or a single knight.
  const cases: Array<{ variant: Variant; fen: string; move: string; result: string }> = [
    { variant: 'standard', fen: '4k3/8/8/8/8/8/8/R3K3 w - - 0 1', move: 'a1a2', result: '1/2-1/2' },
    { variant: 'standard', fen: '4k3/8/8/8/8/8/1n6/R3K3 w - - 0 1', move: 'a1a3', result: '0-1' },
    { variant: 'standard', fen: '4k3/8/8/8/8/8/1q6/R3K3 w - - 0 1', move: 'a1a3', result: '0-1' },
    { variant: 'chess960', fen: '', move: '', result: '0-1' },
    { variant: 'kingofthehill', fen: '4k3/8/8/8/8/8/8/R3K3 w - - 0 1', move: 'a1a2', result: '0-1' },
    { variant: 'threecheck', fen: '4k3/8/8/8/8/8/8/R3K3 w - - 3+3 0 1', move: 'a1a2', result: '1/2-1/2' },
    { variant: 'atomic', fen: '4k3/8/8/8/8/8/1n6/R3K3 w - - 0 1', move: 'a1a3', result: '0-1' },
    { variant: 'crazyhouse', fen: '4k3/8/8/8/8/8/8/R3K3[] w - - 0 1', move: 'a1a2', result: '0-1' },
    { variant: 'racingkings', fen: '8/8/8/8/8/8/k1K5/r7 w - - 0 1', move: 'c2d3', result: '0-1' },
    { variant: 'horde', fen: '4k3/8/8/8/8/8/PPPPPPPP/8 w - - 0 1', move: 'a2a3', result: '0-1' },
  ];
  for (const c of cases) {
    let start: Game;
    let whiteMove = c.move;
    let blackMove = 'e8d8';
    if (c.variant === 'chess960') {
      start = Game.create({ gameId: 'g', variant: 'chess960', chess960StartId: 518, timeControl: SUDDEN, players: { white: 'w', black: 'b' }, at: T0 }).game;
      whiteMove = 'e2e4';
      blackMove = 'e7e5';
    } else {
      start = create(SUDDEN, { variant: c.variant, fen: c.fen });
    }
    if (c.variant === 'racingkings') blackMove = 'a2b3';
    const game = play(play(start, whiteMove, T0 + 1_000), blackMove, T0 + 2_000);
    const deadline = game.flagDeadline!;
    assert.equal(game.timeoutDue(deadline), true, c.variant);
    const claimed = game.claimFlag(deadline);
    assert.equal((claimed.events[0] as Extract<GameEvent, { type: 'GameEnded' }>).result, c.result, `${c.variant} ${c.fen}`);
    assert.deepEqual(game.playMove(whiteMove === 'e2e4' ? 'g1f3' : whiteMove, deadline).events, claimed.events, 'a late move records the same ending');
  }
});

test('replay rebuilds the same deadline, because the stored move carries the charged time', () => {
  const r1 = create(FISCHER).playMove('e2e4', T0 + 1_234);
  const r2 = r1.game.playMove('e7e5', T0 + 7_777);
  const events = [
    ...Game.create({ gameId: 'g', timeControl: FISCHER, players: { white: 'w', black: 'b' }, at: T0 }).events,
    ...r1.events,
    ...r2.events,
  ];
  const replayed = Game.fromEvents(events);
  assert.equal(replayed.flagDeadline, r2.game.flagDeadline);
  const move = r2.events[0] as Extract<GameEvent, { type: 'MovePlayed' }>;
  assert.equal(replayed.flagDeadline, move.at + move.remaining.w, 'the stored remaining time is what the queue reads');
});

test('an expired reservation cannot pause a later turn or prevent the other player from moving',()=>{
  const day=86_400_000;
  const {events}=Game.create({gameId:'away',rated:false,at:T0,players:{white:'alice',black:'bob'},
    timeControl:{kind:'daily',initialMs:day,incrementMs:0,delayMs:0}});
  const start=Game.fromEvents(events);
  const waiting=start.accountVacation('b',T0+100);
  const current=waiting.game.accountVacation('w',T0+200);
  const at=T0+day+100;
  const moved=current.game.playMove('e2e4',at);
  const replay=Game.fromEvents([...events,...waiting.events,...current.events,...moved.events]);
  assert.equal(replay.flagDeadline,at+day);
  assert.equal(replay.snapshot().reservedVacation,null);
  assert.equal(replay.snapshot().vacationUsed?.b,undefined);
  const manual=replay.startVacation('b',at+1);
  assert.equal(manual.game.flagDeadline,at+2*day);
  assert.equal(Game.fromEvents([...events,...waiting.events,...current.events,...moved.events,...manual.events]).flagDeadline,at+2*day);
  assert.equal(replay.playMove('e7e5',at+1).game.turn,'w');
});
