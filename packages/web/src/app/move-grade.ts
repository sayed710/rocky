import { Position, squareFromName, typeOf, type Piece, type Variant } from '@chess-platform/core';
import type { AnalysisEvaluation, AnalysisResponse, GameReviewClassification } from '../api/models.js';

/*
 * Grades a move tried on the analysis board, where no server review exists. The thresholds are those of
 * the server's game review (packages/api/src/game-review/classification.ts) for an average player, so
 * the same move gets the same name in both places.
 */
const VALUE = { p: 100, n: 300, b: 300, r: 500, q: 900, k: 0 } as const;
const SACRIFICE = 200;

/** What a position is worth to the side to move, from 0 (lost) to 1 (won). */
export function expectedPoints({ type, value }: AnalysisEvaluation): number {
  if (type === 'mate') return value > 0 ? 1 : 0;
  return 1 / (1 + Math.exp(-0.00425 * value));
}

const worth = (piece: Piece | null | undefined): number => (piece ? VALUE[typeOf(piece)] : 0);

/** Whether the piece just moved can be taken for clearly less than it is worth. */
function offersMaterial(before: Position, uci: string): boolean {
  if (uci.includes('@')) return false;
  const { board } = before.snapshot();
  const to = squareFromName(uci.slice(2, 4));
  const moved = worth(board[squareFromName(uci.slice(0, 2))]);
  if (moved < 300) return false;
  const given = moved - worth(board[to]);
  const after = before.play(uci);
  return after.legalMoves().some((capture) => {
    if (capture.to !== to) return false;
    const recaptured = after.play(capture).legalMoves().some((reply) => reply.to === to);
    return given - (recaptured ? worth(capture.piece) : 0) >= SACRIFICE;
  });
}

const outcome = (win: number): number => (win < 0.45 ? 0 : win < 0.7 ? 1 : 2);

/** `after` is the opponent's view of the new position; null when the game ended with the move. */
export function gradeMove(input: {
  readonly before: AnalysisResponse;
  readonly variant: Variant;
  readonly uci: string;
  readonly after: AnalysisEvaluation | null;
  /** The mover's points when the move ended the game. */
  readonly ended?: number;
  readonly recapture: boolean;
}): GameReviewClassification | null {
  const [first, second] = input.before.lines;
  if (!first) return null;
  const isBest = first.moves[0] === input.uci;
  const winBefore = expectedPoints(first.evaluation);
  const winAfter = input.after ? 1 - expectedPoints(input.after) : input.ended ?? 0.5;
  const other = second ? expectedPoints(second.evaluation) : null;
  const loss = Math.max(0, winBefore - winAfter);
  const without = isBest ? other : winBefore;
  const usual = input.variant === 'standard' || input.variant === 'chess960';
  if (usual && without !== null && without < 0.97 && loss < 0.02 && winAfter >= 0.5
    && offersMaterial(Position.fromFen(input.before.fen, input.variant), input.uci)) return 'brilliant';
  if (isBest) {
    return other !== null && !input.recapture && winBefore - other >= 0.1 && outcome(winBefore) > outcome(other) ? 'great' : 'best';
  }
  if (winBefore >= 0.8 && winAfter < 0.6) return 'missed_win';
  if (loss < 0.02) return 'excellent';
  if (loss < 0.05) return 'good';
  if (loss < 0.1) return 'inaccuracy';
  return loss < 0.2 ? 'mistake' : 'blunder';
}
