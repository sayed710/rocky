import test from 'node:test';
import assert from 'node:assert/strict';
import type { GameReviewClassification, GameReviewMove, GameReviewResponse } from '../src/api/models.js';
import { keyMoments, legalTargets, moveReason, whiteEvaluation } from '../src/app/review-walk.js';

const WHITE = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BLACK = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

function move(classification: GameReviewClassification, patch: Partial<GameReviewMove> = {}): GameReviewMove {
  return {
    ply: 1, san: 'a6', move: 'a7a6', fenBefore: BLACK, classification,
    assessment: {
      fen: BLACK, variant: 'standard', move: 'a7a6', classification: 'mistake',
      before: { evalKind: 'cp', evalValue: 20, evalLabel: '+0.20' },
      after: { kind: 'evaluation', evalKind: 'cp', evalValue: -130, evalLabel: '-1.30' },
      centipawnLoss: 150, bestMove: 'e7e5', bestLine: ['e7e5'], depth: 16,
    },
    ...patch,
  };
}
const review = (moves: GameReviewMove[], patch: object = {}): GameReviewResponse => ({
  gameId: 'g', variant: 'standard', playerColor: 'white', result: '1-0', termination: 'checkmate', moves,
  summary: {} as GameReviewResponse['summary'], totalPlayerMoves: moves.length, analyzedPlayerMoves: moves.length,
  isPartial: false, ...patch,
});

test('the walk stops at the last book move, every telling move of both sides, and the last move', () => {
  const moves = (['book', 'book', 'inaccuracy', 'great', 'best', 'mistake', 'miss', 'good', 'missed_win', 'brilliant',
    'blunder', 'excellent', 'good'] as const).map((c) => move(c));
  assert.deepEqual(keyMoments(moves), [1, 3, 5, 6, 8, 9, 10, 12]);
});

test('a last move that is telling itself is one stop, not two', () => {
  assert.deepEqual(keyMoments([move('good'), move('blunder')]), [1]);
});

test('a quiet game starts at its first move and an empty one has no stops', () => {
  assert.deepEqual(keyMoments([move('good'), move('inaccuracy'), move('best')]), [0, 2]);
  assert.deepEqual(keyMoments([move('good')]), [0]);
  assert.deepEqual(keyMoments([]), []);
});

test('evaluations are turned to White’s side', () => {
  assert.equal(whiteEvaluation(move('mistake'), false).text, '-0.20');
  assert.equal(whiteEvaluation(move('mistake'), true).text, '+1.30');
  const mate = move('miss');
  const mated = { ...mate, assessment: { ...mate.assessment, before: { evalKind: 'mate' as const, evalValue: 3, evalLabel: '#3' } } };
  assert.deepEqual(whiteEvaluation(mated, false), { score: -1, text: '−M3' });
  assert.equal(whiteEvaluation({ ...mated, fenBefore: WHITE }, false).text, 'M3');
});

test('an error is explained by the change in standing when the API sends winning chances', () => {
  const said = (before: number, after: number, ar = false) =>
    moveReason(review([move('mistake', { winBefore: before, winAfter: after })]), 0, ar);
  assert.equal(said(0.9, 0.5), 'Black was winning and is now equal.');
  assert.equal(said(0.9, 0.5, true), 'الأسود كان فائزًا وأصبح متعادلًا.');
  assert.equal(said(0.75, 0.62), 'Black is still better, but gave up \u206613%\u2069 of the winning chances.');
  assert.match(said(0.5, 0.5), /fell by 1\.50 pawns/);
});

test('an error still says what the move did on the board', () => {
  const older = move('blunder', { move: 'd1d5', san: 'Rxd5', fenBefore: '4k3/8/4p3/3p4/8/8/8/3RK3 w - - 0 1' });
  const takes = { ...older, winBefore: 0.9, winAfter: 0.5 };
  assert.equal(moveReason(review([takes]), 0, false).replace(/[\u2066\u2069]/g, ''),
    'Takes the pawn on d5. White was winning and is now equal.');
  assert.equal(moveReason(review([older]), 0, false).replace(/[\u2066\u2069]/g, ''),
    'Takes the pawn on d5. The evaluation fell by 1.50 pawns for the moving side.');
  // Chess960 and the variants keep the evaluation alone: the deed only reads standard positions.
  assert.equal(moveReason(review([takes], { variant: 'atomic' }), 0, false), 'White was winning and is now equal.');
});

test('an older API keeps the pawn wording', () => {
  assert.equal(moveReason(review([move('mistake')]), 0, false), 'The evaluation fell by 1.50 pawns for the moving side.');
});

test('only the last book move names the opening, and only when it is known', () => {
  const moves = [move('book'), move('book'), move('good')];
  const known = review(moves, { opening: { eco: 'C20', name: 'King’s Pawn Game', ply: 2 } });
  assert.equal(moveReason(known, 1, false), 'Opening: \u2066King’s Pawn Game (C20)\u2069');
  assert.equal(moveReason(known, 0, false), 'A known opening move.');
  assert.equal(moveReason(review(moves), 1, false), 'A known opening move.');
});

test('retry offers the legal moves of the side to move only', () => {
  const targets = legalTargets(BLACK);
  assert.deepEqual([...targets.get('e7')!].sort(), ['e5', 'e6']);
  assert.equal(targets.has('d2'), false);
});
