import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StructuralFenValidator, InvalidFenError } from '../src/index.js';
import { START_FEN } from './helpers.js';

const v = new StructuralFenValidator();

test('accepts the standard starting position', () => {
  assert.doesNotThrow(() => v.validate(START_FEN, 'chess'));
});

test('accepts a Crazyhouse FEN with a pocket', () => {
  assert.doesNotThrow(() => v.validate('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR[] w KQkq - 0 1', 'crazyhouse'));
});

test('accepts a board-and-side-only FEN', () => {
  assert.doesNotThrow(() => v.validate('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w', 'chess'));
});

test('rejects an empty FEN', () => {
  assert.throws(() => v.validate('', 'chess'), InvalidFenError);
});

test('rejects a FEN with no side-to-move field', () => {
  assert.throws(() => v.validate('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', 'chess'), InvalidFenError);
});

test('rejects an illegal side-to-move token', () => {
  assert.throws(() => v.validate('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR x KQkq - 0 1', 'chess'), InvalidFenError);
});

test('rejects hostile characters', () => {
  assert.throws(() => v.validate('rnbq; rm -rf / w', 'chess'), InvalidFenError);
});

/** Stockfish 19 ends its own process on each of these (ADR-0193). */
const STOCKFISH_REFUSES: readonly (readonly [string, string])[] = [
  ['nine pawns', 'rnbqkbnr/pppppppp/8/8/8/P7/PPPPPPPP/1NBQKBNR w Kkq - 0 1'],
  ['a second queen beside eight pawns', 'rnbqkbnr/pppppppp/8/8/8/Q7/PPPPPPPP/1NBQKBNR w Kkq - 0 1'],
  ['a pawn on the last rank', 'P3k3/8/8/8/8/8/8/4K3 w - - 0 1'],
  ['a pawn on the first rank', '4k3/8/8/8/8/8/8/p3K3 w - - 0 1'],
  ['no black king', '8/8/8/8/8/8/8/4K3 w - - 0 1'],
  ['two white kings', '4k3/8/8/8/8/8/8/K3K3 w - - 0 1'],
  ['a short rank', '4k3/7/8/8/8/8/8/4K3 w - - 0 1'],
  ['seven ranks', '4k3/8/8/8/8/8/4K3 w - - 0 1'],
  ['a promoted-piece mark', '4k3/8/8/8/8/8/8/Q~3K3 w - - 0 1'],
  ['five castling rights', 'r3k2r/8/8/8/8/8/8/R3K2R w KQkqK - 0 1'],
  ['an empty castling field', '4k3/8/8/8/8/8/8/4K3 w  - 0 1'],
  ["an en-passant square on the mover's own side", 'rnbqkbnr/1ppppppp/8/p7/8/8/PPPPPPPP/RNBQKBNR b KQkq a6 0 1'],
  ['a halfmove clock past the limit', '4k3/8/8/8/8/8/8/4K3 w - - 32768 1'],
  ['a negative halfmove clock', '4k3/8/8/8/8/8/8/4K3 w - - -1 1'],
  ['a move number past the limit', '4k3/8/8/8/8/8/8/4K3 w - - 0 100001'],
];

test('refuses the positions that make Stockfish end its process', () => {
  for (const variant of ['standard', 'chess', 'chess960']) {
    for (const [what, fen] of STOCKFISH_REFUSES) assert.throws(() => v.validate(fen, variant), InvalidFenError, `${what} (${variant})`);
  }
});

test('still accepts the unusual positions Stockfish plays', () => {
  for (const fen of [
    'rnbqkbnr/1ppppppp/8/8/8/Q7/1PPPPPPP/RNBQKBNR w KQkq - 0 1', // a pawn became a queen
    'QQQQ1k2/QQQQ4/8/8/8/8/8/4K3 b - - 0 1', // its own queen and seven promoted ones
    'rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3',
    '4k3/8/8/8/8/8/8/4K3 w - - 32767 0',
    'bqnrkrnb/pppppppp/8/8/8/8/PPPPPPPP/BQNRKRNB w FDfd - 0 1',
  ]) assert.doesNotThrow(() => v.validate(fen, 'chess960'), fen);
});

test('leaves the other variants to their own engine', () => {
  // Horde has thirty-six white pawns, some on the first rank, and no white king.
  assert.doesNotThrow(() => v.validate('rnbqkbnr/pppppppp/8/1PP2PP1/PPPPPPPP/PPPPPPPP/PPPPPPPP/PPPPPPPP w kq - 0 1', 'horde'));
});

test('rejects an over-long string', () => {
  assert.throws(() => v.validate(`${'8/'.repeat(120)}8 w`, 'chess'), InvalidFenError);
});
