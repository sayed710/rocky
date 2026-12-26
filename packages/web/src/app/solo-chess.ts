/**
 * Solo chess (ADR-0198): every move takes a piece, a piece moves twice at most, the king is never taken, and one piece
 * is left at the end. The rules, a solver, and boards made from a seed: the same number is the same board everywhere,
 * so none of the numbers below may change once players have their levels.
 */
import { numbers } from './puzzle-streak.js';

export const SOLO_MODES = ['levels', 'today', 'rush'] as const;
export type SoloMode = (typeof SOLO_MODES)[number];
export const soloPath = (mode: SoloMode): string => (mode === 'levels' ? '/solo' : `/solo/${mode}`);

/** 64 characters from a1 to h8: a dot, or a letter for the kind of piece and the moves it has left. */
export type SoloBoard = string;
export type Capture = readonly [from: number, to: number];
export type SoloRole = 'p' | 'n' | 'b' | 'r' | 'q' | 'k';
export interface SoloPiece { readonly role: SoloRole; readonly left: number }

const ROLES = 'pnbrqk';
const EMPTY = '.';
const LAST_RANK = 56;
/** How often one piece may take. */
export const TAKES = 2;
const A = 97;
const code = (role: SoloRole, left: number): string => String.fromCharCode(A + ROLES.indexOf(role) * (TAKES + 1) + left);
export function pieceAt(board: SoloBoard, square: number): SoloPiece | null {
  const at = board.charCodeAt(square) - A;
  return at < 0 ? null : { role: ROLES[Math.floor(at / (TAKES + 1))] as SoloRole, left: at % (TAKES + 1) };
}
export const squareName = (square: number): string => 'abcdefgh'[square % 8]! + String(Math.floor(square / 8) + 1);
export const squareOf = (name: string): number => name.charCodeAt(0) - A + 8 * (Number(name[1]) - 1);
const put = (board: SoloBoard, square: number, what: string): SoloBoard => board.slice(0, square) + what + board.slice(square + 1);
export const countPieces = (board: SoloBoard): number => board.replaceAll(EMPTY, '').length;

const STRAIGHT = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const DIAGONAL = [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
const LEAPS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]] as const;
const WAYS: Readonly<Record<SoloRole, readonly (readonly [number, number])[]>> = {
  p: [[1, 1], [-1, 1]], n: LEAPS, b: DIAGONAL, r: STRAIGHT, q: [...STRAIGHT, ...DIAGONAL], k: [...STRAIGHT, ...DIAGONAL],
};
/** The squares in each direction, the nearest first. `back` looks from where a piece landed to where it may have come from. */
function rays(role: SoloRole, square: number, back = false): number[][] {
  const reach = role === 'b' || role === 'r' || role === 'q' ? 7 : 1;
  return WAYS[role].map(([dx, dy]) => {
    const line: number[] = [];
    for (let n = 1; n <= reach; n++) {
      const x = square % 8 + (back ? -dx : dx) * n, y = Math.floor(square / 8) + (back ? -dy : dy) * n;
      if (x < 0 || x > 7 || y < 0 || y > 7) break;
      line.push(x + 8 * y);
    }
    return line;
  });
}

export function captures(board: SoloBoard): Capture[] {
  const found: Capture[] = [];
  for (let from = 0; from < 64; from++) {
    const piece = pieceAt(board, from);
    if (!piece?.left) continue;
    for (const line of rays(piece.role, from)) {
      const to = line.find((square) => board[square] !== EMPTY);
      // A pawn does not take on the last rank: nothing is promoted here.
      if (to !== undefined && pieceAt(board, to)!.role !== 'k' && (piece.role !== 'p' || to < LAST_RANK)) found.push([from, to]);
    }
  }
  return found;
}
export function take(board: SoloBoard, [from, to]: Capture): SoloBoard {
  const { role, left } = pieceAt(board, from)!;
  return put(put(board, from, EMPTY), to, code(role, left - 1));
}

/** The odds that somebody who takes at random clears the board; 0 where it cannot be cleared. */
export function odds(board: SoloBoard, known = new Map<SoloBoard, number>()): number {
  const before = known.get(board);
  if (before !== undefined) return before;
  const ways = captures(board);
  const value = countPieces(board) === 1 ? 1 : ways.length ? ways.reduce((sum, way) => sum + odds(take(board, way), known), 0) / ways.length : 0;
  known.set(board, value);
  return value;
}
/** Every capture that clears the board from here, in order; null where it cannot be done. `lost` remembers the dead ends. */
export function solution(board: SoloBoard, lost = new Set<SoloBoard>()): readonly Capture[] | null {
  if (countPieces(board) === 1) return [];
  if (lost.has(board)) return null;
  for (const way of captures(board)) {
    const rest = solution(take(board, way), lost);
    if (rest) return [way, ...rest];
  }
  lost.add(board);
  return null;
}

type Random = () => number;
const oneOf = <T>(random: Random, list: readonly T[] | string): T => list[Math.floor(random() * list.length)] as T;
/** Pawns and knights often, a queen seldom: she reaches too much. */
const SUPPLY = 'ppppnnnnbbbrrrq';
const KING_SHARE = 0.6;

/** Backwards from the last piece: one steps back, and what it took stands where it was. So there is always a way. */
function unwind(random: Random, size: number, king: boolean): SoloBoard | null {
  let board: SoloBoard = put(EMPTY.repeat(64), Math.floor(random() * 64), code(king ? 'k' : oneOf<SoloRole>(random, 'nbrq'), 0));
  for (let count = 1, tries = 0; count < size; tries++) {
    if (tries > size * 12) return null;
    const on = [...board].flatMap((what, square) => (what === EMPTY ? [] : [square]));
    const at = oneOf<number>(random, on), { role, left } = pieceAt(board, at)!;
    if (left === TAKES) continue;
    const from = rays(role, at, true).flatMap((line) => {
      const stop = line.findIndex((square) => board[square] !== EMPTY);
      return stop < 0 ? line : line.slice(0, stop);
    }).filter((square) => role !== 'p' || (square >= 8 && at < LAST_RANK));
    if (!from.length) continue;
    const taken = oneOf<SoloRole>(random, SUPPLY);
    if (taken === 'p' && (at < 8 || at >= LAST_RANK)) continue;
    board = put(put(board, oneOf<number>(random, from), code(role, left + 1)), at, code(taken, 0));
    count++;
  }
  // Every piece starts with both of its moves, needed or not.
  return [...board].map((what, square) => (what === EMPTY ? what : code(pieceAt(board, square)!.role, TAKES))).join('');
}

/** Weighing a board takes longer with every piece on it, and luck helps less, so of the large ones fewer are compared. */
const candidates = (size: number): number => (size <= 8 ? 12 : size === 9 ? 5 : size === 10 ? 2 : 1);
/** Of several boards the one that is hardest to clear by luck. */
export function makeBoard(random: Random, size: number): SoloBoard {
  let best: SoloBoard | null = null, least = 2;
  for (let left = candidates(size); left > 0 || best === null;) {
    const board = unwind(random, size, random() < KING_SHARE);
    if (!board) continue;
    const luck = candidates(size) === 1 ? 0 : odds(board);
    if (luck < least) [best, least] = [board, luck];
    left--;
  }
  return best;
}

export const MOST_LEVELS = 999;
/** How many pieces the levels up to a number have. */
const GROWTH: readonly (readonly [upTo: number, size: number])[] = [[3, 3], [8, 4], [15, 5], [25, 6], [40, 7], [60, 8], [85, 9], [120, 10], [160, 11], [MOST_LEVELS, 12]];
export const levelSize = (level: number): number => GROWTH.find(([upTo]) => level <= upTo)![1];
/** Seeds of the levels and of the days lie far apart, so that no day repeats a level. */
const seeded = (kind: number, number: number): Random => numbers((kind * 1_000_003 + number * 7919).toString(36));
export const levelBoard = (level: number): SoloBoard => makeBoard(seeded(1, level), levelSize(level));
/** Easy on Monday, hard on Sunday. Day 0 was a Thursday. */
const WEEK = [7, 8, 8, 9, 6, 6, 7] as const;
export const dayBoard = (day: number): SoloBoard => makeBoard(seeded(2, day), WEEK[day % 7]!);
/** Against the clock they grow slowly: a new board has to come at once. */
export const rushBoard = (seed: number, solved: number): SoloBoard => makeBoard(seeded(3 + seed, solved), Math.min(8, 3 + Math.floor(solved / 3)));

/** What the board component draws: a piece without a move left turns black. */
export function soloFen(board: SoloBoard): string {
  const rank = (y: number): string => [...board.slice(8 * y, 8 * y + 8)].map((_, x) => {
    const piece = pieceAt(board, 8 * y + x);
    return !piece ? '1' : piece.left ? piece.role.toUpperCase() : piece.role;
  }).join('').replace(/1+/g, (gap) => String(gap.length));
  return `${[7, 6, 5, 4, 3, 2, 1, 0].map(rank).join('/')} w - - 0 1`;
}
