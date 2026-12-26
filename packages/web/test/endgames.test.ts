import test from 'node:test';
import assert from 'node:assert/strict';
import { Position } from '@chess-platform/core';
import { ENDGAMES } from '../src/app/endgame-catalog.js';
import { clearlyWon, keeps, otherSideMove, placement } from '../src/app/endgame-play.js';
import { parseRoute, routeToPath } from '../src/app/router.js';
import { inTablebase, tableAnswer, type TableAnswer, type TableMove } from '../src/app/tablebase.js';

const move = (uci: string, outcome: TableMove['outcome'], mate: number | null = null): TableMove => ({ uci, san: uci, outcome, mate });

test('every endgame is a legal position the tablebase knows, named in both languages, once', () => {
  assert.equal(new Set(ENDGAMES.map(({ id }) => id)).size, ENDGAMES.length);
  assert.equal(new Set(ENDGAMES.map(({ fen }) => placement(fen))).size, ENDGAMES.length);
  for (const { id, fen, name, idea } of ENDGAMES) {
    const position = Position.fromFen(fen);
    assert.ok(inTablebase(fen) && !position.status().over && position.legalMoves().length, id);
    assert.ok(name.every(Boolean) && idea.every(Boolean), id);
    assert.deepEqual(parseRoute(routeToPath({ name: 'endgame', id })), { name: 'endgame', id });
  }
  assert.deepEqual(parseRoute('/endgames/nothing'), { name: 'not-found' });
});

test('the tablebase is read from the side that plays, and a win the fifty-move rule spoils is a draw', () => {
  const answer = tableAnswer({
    category: 'win', dtm: 5,
    moves: [
      { uci: 'a1a8', san: 'Ra8#', category: 'loss', dtm: 0 }, { uci: 'a1a7', san: 'Ra7', category: 'loss', dtm: -4 },
      { uci: 'a1a2', san: 'Ra2', category: 'blessed-loss', dtm: null }, { uci: 'a1b1', san: 'Rb1', category: 'win', dtm: 7 },
    ],
  });
  assert.deepEqual([answer.outcome, answer.mate], ['win', 3]);
  assert.deepEqual(answer.moves.map(({ outcome, mate }) => [outcome, mate]), [['win', 1], ['win', 3], ['draw', null], ['loss', 4]]);
  assert.throws(() => tableAnswer({ category: 'unknown' }));
  assert.deepEqual(tableAnswer({ category: 'maybe-win', dtm: 40, moves: [{ uci: 'a1a7', san: 'Ra7', category: 'maybe-loss', dtm: -38 }] }),
    { outcome: 'win', mate: null, unsure: true, moves: [{ uci: 'a1a7', san: 'Ra7', outcome: 'win', mate: null, unsure: true }] }, 'no promise the fifty-move rule may break');
  assert.equal(inTablebase('8/8/8/8/8/8/8/R3K2k w Q - 0 1'), false, 'castling');
  assert.equal(inTablebase('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1'), false);
});

test('a goal is kept by a result at least as good', () => {
  assert.deepEqual((['win', 'draw', 'loss'] as const).map((outcome) => [keeps('win', outcome), keeps('mate', outcome), keeps('draw', outcome)]),
    [[true, true, true], [false, false, true], [false, false, false]]);
});

test('a win is clear with a rook more and no pawn left to stop', () => {
  const start = '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1';
  assert.equal(clearlyWon('8/8/8/4k3/8/8/8/R3K3 w - - 0 1', start, 'w'), true);
  assert.equal(clearlyWon('8/8/8/4k3/8/8/8/R3K3 w - - 0 1', start, 'b'), false);
  assert.equal(clearlyWon('8/8/8/4k2p/8/8/8/R3K3 w - - 0 1', start, 'w'), false);
  assert.equal(clearlyWon('8/8/8/4k3/8/8/8/2B1KB2 w - - 0 1', start, 'w'), false, 'two bishops still have to be shown');
  assert.equal(clearlyWon('8/8/8/4kr2/8/8/8/Q3K3 b - - 0 1', start, 'w'), false);
  const bishop = '8/8/8/3kb3/8/8/8/Q3K3 w - - 0 1';
  assert.equal(clearlyWon(bishop, bishop, 'w'), false, 'the bishop still has to be won');
  assert.equal(clearlyWon('8/8/8/3kQ3/8/8/8/4K3 b - - 0 1', bishop, 'w'), true);
});

test('the other side holds out when it loses, and when it draws asks the harder question and avoids repeating', async () => {
  const fen = '8/8/8/4k3/8/8/8/R3K3 b - - 0 1';
  const lost: TableAnswer = { outcome: 'loss', mate: 12, moves: [move('e5e4', 'loss', 12), move('e5d5', 'loss', 9)] };
  assert.equal((await otherSideMove(fen, lost, new Set(), () => assert.fail('nothing to ask'))).uci, 'e5e4');

  const drawn: TableAnswer = { outcome: 'draw', mate: null, moves: [move('e5e4', 'draw'), move('e5d5', 'draw'), move('e5f5', 'draw'), move('e5e6', 'loss')] };
  const answers = (asked: string): Promise<TableAnswer> => {
    const hard = placement(asked).startsWith('8/8/8/3k4');
    return Promise.resolve({ outcome: 'draw', mate: null, moves: [move('a1a2', 'draw'), move('a1a3', hard ? 'loss' : 'draw')] });
  };
  assert.equal((await otherSideMove(fen, drawn, new Set(), answers, () => 0)).uci, 'e5d5');
});
