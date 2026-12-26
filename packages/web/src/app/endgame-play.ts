import { Position } from '@chess-platform/core';
import type { EndgameGoal } from './endgame-catalog.js';
import type { Outcome, TableAnswer, TableMove } from './tablebase.js';

const VALUE: Readonly<Record<string, number>> = { q: 9, r: 5, b: 3, n: 3, p: 1 };
/** A rook ahead is won by the basic checkmates, which have their own exercises. */
const CLEAR_LEAD = 5;
/** How many of the other side's drawing moves are tried. */
const TRIES = 3;

/** Does this result still reach the goal? */
export const keeps = (goal: EndgameGoal, outcome: Outcome): boolean => outcome === 'win' || (goal === 'draw' && outcome === 'draw');

/**
 * A won ending is over once only a basic checkmate is left: a rook or more ahead, no pawn to stop, and more
 * than the player had at the `start` (a queen against a bishop still has to win the bishop).
 */
export const clearlyWon = (fen: string, start: string, side: 'w' | 'b'): boolean => {
  const now = lead(fen, side);
  return now >= CLEAR_LEAD && now > lead(start, side);
};

/** How much more material `side` has; nothing while it has no rook or queen to mate with, or a pawn is left to stop. */
function lead(fen: string, side: 'w' | 'b'): number {
  const pieces = fen.split(' ')[0]!.replace(/[^a-z]/gi, '');
  const mine = [...pieces].filter((piece) => (piece === piece.toUpperCase()) === (side === 'w')).join('').toLowerCase();
  const theirs = [...pieces].filter((piece) => (piece === piece.toUpperCase()) !== (side === 'w')).join('').toLowerCase();
  const worth = (set: string): number => [...set].reduce((sum, piece) => sum + (VALUE[piece] ?? 0), 0);
  return /[qr]/.test(mine) && !theirs.includes('p') ? worth(mine) - worth(theirs) : 0;
}

/**
 * The other side's move. When it is losing it holds out as long as it can. When the ending is a draw every
 * move is equal to the tablebase, so it tries a few and takes the one that leaves the player the fewest answers.
 */
export async function otherSideMove(
  fen: string, answer: TableAnswer, seen: ReadonlySet<string>, ask: (fen: string) => Promise<TableAnswer>, random: () => number = Math.random,
): Promise<TableMove> {
  const best = answer.moves.filter((move) => move.outcome === answer.outcome);
  if (answer.outcome !== 'draw' || best.length < 2) return best[0] ?? answer.moves[0]!;
  const position = Position.fromFen(fen);
  const tried = best.map((move) => ({ move, order: random(), after: after(position, move.uci) }))
    .sort((a, b) => Number(seen.has(placement(a.after.fen()))) - Number(seen.has(placement(b.after.fen()))) || a.order - b.order).slice(0, TRIES);
  const shares = await Promise.all(tried.map(async ({ after: next }) => {
    if (next.status().over) return Infinity;
    const { moves } = await ask(next.fen());
    return moves.filter((reply) => reply.outcome !== 'loss').length / moves.length;
  }));
  return tried[shares.indexOf(Math.min(...shares))]!.move;
}

/** A position without its move counters. */
export const placement = (fen: string): string => fen.split(' ').slice(0, 4).join(' ');

export function after(position: Position, uci: string): Position {
  return position.play(position.legalMoves().find((move) => position.toUci(move) === uci)!);
}
