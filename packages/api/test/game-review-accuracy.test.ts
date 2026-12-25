import test from 'node:test';
import assert from 'node:assert/strict';
import type { MistakePredictionOutcome } from '../src/analysis/mistake-prediction-service.js';
import type { FinishedGameForReview } from '../src/game-review/finished-game-review.js';
import {
  combinedAccuracy,
  estimateGameRating,
  expectedPoints,
  gamePhases,
  moveAccuracy,
  reviewInsights,
  type AssessedMove,
} from '../src/game-review/accuracy.js';

const FULL_BOARD = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
const ROOK_ENDING = '4k2r/8/8/8/8/8/8/R3K3';

type After = number | '1-0' | '0-1' | '1/2-1/2';

/** One assessed move; White plays the odd plies. Evaluations are centipawns for the mover. */
function assessed(
  ply: number,
  before: number,
  after: After,
  options: { board?: string; best?: boolean; alternative?: number } = {},
): AssessedMove {
  const move = 'a2a3';
  const fenBefore = `${options.board ?? FULL_BOARD} ${ply % 2 === 1 ? 'w' : 'b'} - - 0 1`;
  const assessment: MistakePredictionOutcome = {
    fen: fenBefore, variant: 'standard', move, classification: 'ok',
    before: { evalKind: 'cp', evalValue: before, evalLabel: '' },
    after: typeof after === 'number'
      ? { kind: 'evaluation', evalKind: 'cp', evalValue: after, evalLabel: '' }
      : { kind: 'terminal', reason: 'checkmate', result: after, label: '' },
    centipawnLoss: null, bestMove: options.best ? move : 'h2h3', bestLine: [], depth: 16,
  };
  return {
    ply, san: 'a3', move, fenBefore, assessment,
    ...(options.alternative === undefined
      ? {}
      : { alternative: { move: 'h2h3', evaluation: { kind: 'cp' as const, value: options.alternative } } }),
  };
}

/** Conclude a review of `moves`; unless a case says otherwise they are the whole game. */
function insights(
  moves: readonly AssessedMove[],
  overrides: Partial<Omit<Parameters<typeof reviewInsights>[0], 'moves' | 'game'>> & { played?: FinishedGameForReview['moves'] } = {},
) {
  const { played, ...rest } = overrides;
  const game: FinishedGameForReview = {
    gameId: 'game', variant: 'standard', speed: 'blitz', white: 'w', black: 'b', result: '1-0', termination: 'resignation',
    moves: played ?? moves.map(({ ply, san, move, fenBefore }) =>
      ({ ply, san, uci: move, fenBefore, by: ply % 2 === 1 ? 'w' as const : 'b' as const })),
  };
  return reviewInsights({ game, moves, ratings: { white: null, black: null }, bookPly: 0, isPartial: false, ...rest });
}

const near = (actual: number | null, expected: number, tolerance = 0.005) =>
  assert.ok(actual !== null && Math.abs(actual - expected) <= tolerance, `${actual} is not about ${expected}`);

test('expected points grow with the rating of the player holding the advantage', () => {
  assert.equal(expectedPoints('cp', 0, 1200), 0.5);
  near(expectedPoints('cp', 300, 600), 0.711);
  near(expectedPoints('cp', 300, 2400), 0.839);
  assert.equal(expectedPoints('cp', 300, 100), expectedPoints('cp', 300, 600));
  assert.equal(expectedPoints('cp', 300, 3000), expectedPoints('cp', 300, 2400));
  assert.equal(expectedPoints('cp', 300, null), expectedPoints('cp', 300, 1500));
  near(expectedPoints('cp', -300, 2400), 1 - 0.839);
  assert.equal(expectedPoints('mate', 3, 1500), 1);
  assert.equal(expectedPoints('mate', -3, 1500), 0);
});

test('move accuracy falls from 100 to 0 as expected points are lost', () => {
  near(moveAccuracy(0), 100);
  near(moveAccuracy(0.1), 50.69, 0.01);
  assert.equal(moveAccuracy(1), 0);
});

test('combined accuracy averages the arithmetic and harmonic means, and survives zeros', () => {
  assert.equal(combinedAccuracy([]), null);
  near(combinedAccuracy([100, 50]), 70.83);
  near(combinedAccuracy([100, 0]), 25.99);
});

test('the game rating moves 30 points per accuracy point, in steps of 50, within bounds', () => {
  assert.equal(estimateGameRating(1500, 80), 1500);
  assert.equal(estimateGameRating(1500, 85.2), 1650);
  assert.equal(estimateGameRating(200, 40), 100);
  assert.equal(estimateGameRating(3100, 100), 3200);
});

test('phases follow the book, ply 20 and the material left, and an endgame never ends', () => {
  const positions = (endgameAt: number) => Array.from({ length: 60 }, (_, index) => ({
    ply: index + 1,
    fenBefore: `${index + 1 === endgameAt ? ROOK_ENDING : FULL_BOARD} w - - 0 1`,
  }));
  const late = gamePhases(positions(50), 6);
  assert.deepEqual([20, 21, 49, 50, 51].map(late), ['opening', 'middlegame', 'middlegame', 'endgame', 'endgame']);
  assert.deepEqual([24, 25].map(gamePhases(positions(50), 24)), ['opening', 'middlegame'], 'a longer book');
  assert.deepEqual([11, 12, 20].map(gamePhases(positions(12), 0)), ['opening', 'endgame', 'endgame'], 'an early endgame');

  const at = (board: string) => gamePhases([{ ply: 1, fenBefore: `${board} w - - 0 1` }], 0)(1);
  assert.equal(at('3qk3/pppppppp/8/8/8/8/PPPPPPPP/2B1K3'), 'endgame', 'queen and bishop make 12');
  assert.equal(at('3qk3/8/8/8/8/8/8/R3K3'), 'opening', 'queen and rook make 14');
});

test('each side is judged from its own point of view and by its own rating', () => {
  const { moves, players } = insights(
    [assessed(1, 300, 300, { best: true }), assessed(2, 300, 300, { best: true }), assessed(3, 0, '0-1'), assessed(4, 0, '0-1')],
    { ratings: { white: 600, black: 2400 } },
  );
  near(moves[0]!.winBefore, 0.711);
  near(moves[1]!.winBefore, 0.839);
  assert.deepEqual([moves[2]!.winAfter, moves[2]!.classification, moves[2]!.accuracy], [0, 'blunder', 0.8]);
  assert.deepEqual([moves[3]!.winAfter, moves[3]!.classification, moves[3]!.accuracy], [1, 'best', 100]);
  assert.equal(players.white!.summary.blunder, 1);
  assert.equal(players.black!.summary.blunder, 0);
  assert.equal(players.white!.rating, 600);
  assert.equal(insights([assessed(1, 0, '1/2-1/2')]).moves[0]!.winAfter, 0.5);
});

test('book moves count as fully accurate', () => {
  const { moves, players } = insights([assessed(1, 100, -300)], { bookPly: 1 });
  assert.deepEqual([moves[0]!.classification, moves[0]!.accuracy], ['book', 100]);
  assert.equal(players.white!.accuracy, 100);
});

test('the first choice and a mating move are fully accurate, whatever the two searches say', () => {
  const { moves } = insights([assessed(1, 60, 20, { best: true }), assessed(3, 900, '1-0'), assessed(5, 60, 20)]);
  assert.deepEqual(moves.map((move) => [move.classification, move.accuracy === 100]),
    [['best', true], ['best', true], ['good', false]]);
});

test('a side without reviewed moves is null, and a phase without moves is null', () => {
  const { players } = insights([assessed(1, 0, 0)], { ratings: { white: 1500, black: 1600 } });
  assert.equal(players.black, null);
  assert.deepEqual(players.white!.phases, { opening: 100, middlegame: null, endgame: null });
});

test('the game rating needs a rating, a complete review and ten moves', () => {
  const played = (count: number) => Array.from({ length: count }, (_, index) => assessed(index * 2 + 1, 0, 0));
  const ratings = { white: 1500, black: null };
  assert.equal(insights(played(10), { ratings }).players.white!.gameRating, 2100);
  assert.equal(insights(played(9), { ratings }).players.white!.gameRating, null);
  assert.equal(insights(played(10), { ratings, isPartial: true }).players.white!.gameRating, null);
  assert.equal(insights(played(10)).players.white!.gameRating, null);
  assert.equal(insights(played(9), { ratings }).players.white!.accuracy, 100);
});

test('a miss is recognised from the mover\'s own previous move, whichever sides were reviewed', () => {
  const own = [assessed(1, 20, 20), assessed(3, 320, 20)];
  const both = [own[0]!, assessed(2, -20, -320), own[1]!];
  assert.equal(insights(own).moves[1]!.classification, 'miss');
  assert.equal(insights(both).moves[2]!.classification, 'miss');
  assert.equal(insights([own[1]!]).moves[0]!.classification, 'blunder', 'no earlier evaluation to compare with');
});

test('taking back on the square of the opponent\'s capture is best rather than great', () => {
  const find = assessed(3, 20, 20, { best: true, alternative: -200 });
  const reply = (san: string, uci: string) =>
    [{ ply: 2, san, uci, fenBefore: `${FULL_BOARD} b - - 0 1`, by: 'b' as const }];
  assert.equal(insights([find], { played: reply('a6', 'a7a6') }).moves[0]!.classification, 'great');
  assert.equal(insights([find], { played: reply('Bxa3', 'f8a3') }).moves[0]!.classification, 'best');
  assert.equal(insights([find], { played: reply('Bxb4', 'f8b4') }).moves[0]!.classification, 'great');
});

test('each reviewed move carries its time, and older games without clocks carry none', () => {
  const move = assessed(1, 20, 10);
  const played = { ply: 1, san: move.san, uci: move.move, fenBefore: move.fenBefore, by: 'w' as const };
  const timed = insights([move], { played: [{ ...played, moveTimeMs: 1_500, clockMs: 58_500 }] }).moves[0]!;
  assert.deepEqual([timed.moveTimeMs, timed.clockMs], [1_500, 58_500]);
  const untimed = insights([move], { played: [played] }).moves[0]!;
  assert.ok(!('moveTimeMs' in untimed) && !('clockMs' in untimed));
});
