import test from 'node:test';
import assert from 'node:assert/strict';
import type { GameReviewMove } from '../src/api/models.js';
import { moveDeed } from '../src/app/move-deed.js';

const move = (fenBefore: string, uci: string, san: string, ply = 9) =>
  ({ ply, san, move: uci, fenBefore } as GameReviewMove);
const said = (fen: string, uci: string, san: string, previous?: GameReviewMove) =>
  moveDeed(move(fen, uci, san), previous, false).replace(/[\u2066\u2069]/g, '');

test('a capture says what was taken and whether anything defended it', () => {
  assert.equal(said('4k3/8/8/3n4/8/8/8/3RK3 w - - 0 1', 'd1d5', 'Rxd5'), 'Takes a knight that nothing defends.');
  assert.equal(said('4k3/8/4p3/3r4/8/2N5/8/4K3 w - - 0 1', 'c3d5', 'Nxd5'), 'Takes a rook with a knight.');
  assert.equal(said('4k3/8/4p3/3p4/8/2N5/8/4K3 w - - 0 1', 'c3d5', 'Nxd5'), 'Takes the pawn on d5.');
});

test('an en passant capture names the pawn on the square it stood on', () => {
  assert.equal(said('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', 'e5d6', 'exd6'), 'Takes a pawn that nothing defends.');
  assert.equal(said('4k3/2p5/8/3pP3/8/8/8/4K3 w - d6 0 1', 'e5d6', 'exd6'), 'Takes the pawn on d5.');
});

test('a capture on the square just captured on is a recapture', () => {
  const previous = move('4k3/8/8/3n4/8/2N5/8/3RK3 w - - 0 1', 'c3d5', 'Nxd5', 8);
  assert.equal(said('3rk3/8/8/3N4/8/8/8/3RK3 b - - 0 1', 'd8d5', 'Rxd5', previous), 'Takes back on d5.');
});

test('quiet moves name a check, an escape, development or the centre', () => {
  assert.equal(said('4k3/8/8/8/8/8/8/3RK3 w - - 0 1', 'd1d8', 'Rd8+'), 'Gives check.');
  assert.equal(said('4k3/8/8/2p5/3Q4/8/8/4K3 w - - 0 1', 'd4d1', 'Qd1'), 'Moves the attacked queen to safety.');
  const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  assert.equal(said(start, 'g1f3', 'Nf3'), 'Brings the knight into the game.');
  assert.equal(said(start, 'e2e4', 'e4'), 'Claims space in the centre.');
  assert.equal(said(start, 'a2a3', 'a3'), '');
});

test('castling, Arabic, and a move that does not fit its position', () => {
  const castle = move('4k3/8/8/8/8/8/8/4K2R w K - 0 1', 'e1g1', 'O-O');
  assert.match(moveDeed(castle, undefined, false), /^Castles/);
  assert.match(moveDeed(castle, undefined, true), /^تبييت/);
  assert.equal(said('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'a1a8', 'Ra8'), '');
  assert.equal(said('not a position', 'a1a8', 'Ra8'), '');
});
