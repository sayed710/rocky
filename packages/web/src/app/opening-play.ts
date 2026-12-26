import { Position } from '@chess-platform/core';
import type { Opening, OpeningLine } from './opening-catalog.js';
import { lineSteps, type LineStep } from './review-tactics.js';

export const START = Position.initial().fen();

/** The moves of a line as the board needs them. A move that is not legal ends it, which a test rules out. */
export function openingSteps(moves: readonly string[]): readonly LineStep[] {
  let position = Position.initial();
  const played: string[] = [];
  for (const san of moves) {
    const move = position.legalMoves().find((legal) => position.toSan(legal) === san);
    if (!move) break;
    played.push(position.toUci(move));
    position = position.play(move);
  }
  return lineSteps(START, played, played.length);
}

/** The moves that every line of the opening begins with. */
export function sharedMoves({ lines }: Opening): readonly string[] {
  const [first, ...others] = lines.map(({ moves }) => moves);
  const end = first!.findIndex((san, ply) => others.some((moves) => moves[ply] !== san));
  return end < 0 ? first! : first!.slice(0, end);
}

/** The line of the same opening that leaves this one at `ply` with the move `san`. */
export function otherLine({ lines }: Opening, line: OpeningLine, ply: number, san: string): OpeningLine | undefined {
  return lines.find(({ moves }) => moves[ply] === san && line.moves.slice(0, ply).every((move, i) => moves[i] === move));
}

/** Moves with their numbers: 1.e4 e5 2.Nf3. */
export const numbered = (moves: readonly string[]): string =>
  moves.map((san, ply) => (ply % 2 ? san : `${ply / 2 + 1}.${san}`)).join(' ');

/** The name under which a line is remembered. */
export const lineKey = (opening: Pick<Opening, 'id'>, line: OpeningLine): string => `${opening.id}/${line.name[0]}`;
