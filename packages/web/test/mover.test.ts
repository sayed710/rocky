import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Position } from '@chess-platform/core';
import { applyMove, serializePlacement } from '../src/core/mover.js';
import { parsePlacement, STARTING_FEN } from '../src/core/position.js';

function placement(fen: string): string {
  return fen.split(' ')[0] ?? '';
}

test('serializePlacement round-trips the starting position', () => {
  const map = parsePlacement(STARTING_FEN);
  assert.equal(serializePlacement(map), placement(STARTING_FEN));
});

test('normal pawn move updates placement and flips side', () => {
  const out = applyMove(STARTING_FEN, { from: 'e2', to: 'e4' });
  assert.equal(placement(out), 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR');
  assert.equal(out.split(' ')[1], 'b');
});

test('capture removes the target piece', () => {
  const fen = 'rnbqkbnr/pppp1ppp/8/4p3/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 1';
  const out = applyMove(fen, { from: 'd4', to: 'e5' });
  const map = parsePlacement(out);
  assert.deepEqual(map.get('e5'), { color: 'w', role: 'p' });
  assert.equal(map.get('d4'), undefined);
});

test('promotion replaces the pawn with the chosen piece', () => {
  const out = applyMove('4k3/4P3/8/8/8/8/8/4K3 w - - 0 1', { from: 'e7', to: 'e8', promotion: 'q' });
  assert.deepEqual(parsePlacement(out).get('e8'), { color: 'w', role: 'q' });
});

test('kingside castling transfers the rook', () => {
  const fen = '4k3/8/8/8/8/8/8/4K2R w K - 0 1';
  const out = applyMove(fen, { from: 'e1', to: 'g1' });
  const map = parsePlacement(out);
  assert.deepEqual(map.get('g1'), { color: 'w', role: 'k' });
  assert.deepEqual(map.get('f1'), { color: 'w', role: 'r' });
  assert.equal(map.get('h1'), undefined);
});

test('queenside castling transfers the rook', () => {
  const fen = '4k3/8/8/8/8/8/8/R3K3 w Q - 0 1';
  const out = applyMove(fen, { from: 'e1', to: 'c1' });
  const map = parsePlacement(out);
  assert.deepEqual(map.get('c1'), { color: 'w', role: 'k' });
  assert.deepEqual(map.get('d1'), { color: 'w', role: 'r' });
  assert.equal(map.get('a1'), undefined);
});

test('en-passant capture removes the passed pawn', () => {
  // White pawn d5, black pawn just moved e7-e5; white plays dxe6 e.p.
  const fen = '4k3/8/8/3Pp3/8/8/8/4K3 w - e6 0 1';
  const out = applyMove(fen, { from: 'd5', to: 'e6' });
  const map = parsePlacement(out);
  assert.deepEqual(map.get('e6'), { color: 'w', role: 'p' });
  assert.equal(map.get('e5'), undefined); // captured en passant
  assert.equal(map.get('d5'), undefined);
});

test('applyMove is a no-op when the from-square is empty', () => {
  const out = applyMove(STARTING_FEN, { from: 'e4', to: 'e5' });
  assert.equal(placement(out), placement(STARTING_FEN));
});

test('a Crazyhouse board keeps what was taken and spends what is dropped, as the rules do', () => {
  const moves = ['e2e4', 'd7d5', 'e4d5', 'd8d5', 'P@e4', 'P@e6', 'e4d5', 'e6d5', 'Q@e2', 'e8d8'];
  let rules = Position.initial('crazyhouse');
  let fen = rules.fen();
  for (const uci of moves) {
    fen = applyMove(fen, { from: uci.slice(0, 2), to: uci.slice(2) });
    rules = rules.play(uci);
    assert.equal(placement(fen), placement(rules.fen()), uci);
  }
});

test('Crazyhouse promotion, en passant and castling keep the pockets right', () => {
  const play = (fen: string, from: string, to: string, promotion?: 'q'): string =>
    placement(applyMove(fen, { from, to, ...(promotion && { promotion }) }));
  assert.equal(play('1r2k3/P7/8/8/8/8/8/4K3[N] w - - 0 1', 'a7', 'b8', 'q'), '1Q~2k3/8/8/8/8/8/8/4K3[NR]');
  assert.equal(play('1Q~2k3/8/8/8/8/8/8/1r2K3[] b - - 0 1', 'b1', 'b8'), '1r2k3/8/8/8/8/8/8/4K3[p]');
  assert.equal(play('4k3/8/8/3Pp3/8/8/8/4K3[] w - e6 0 1', 'd5', 'e6'), '4k3/8/4P3/8/8/8/8/4K3[P]');
  assert.equal(play('4k3/8/8/8/8/8/8/4K2R[Nq] w K - 0 1', 'e1', 'g1'), '4k3/8/8/8/8/8/8/5RK1[Nq]');
  // Nothing to drop: the position is left alone rather than given a piece from nowhere.
  assert.equal(play('4k3/8/8/8/8/8/8/4K3[n] w - - 0 1', 'N@', 'e4'), '4k3/8/8/8/8/8/8/4K3[n]');
});
