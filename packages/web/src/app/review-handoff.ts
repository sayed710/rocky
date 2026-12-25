import type { GameReviewResponse } from '../api/models.js';
import type { Evaluation } from './eval-bar.js';
import { whiteEvaluation } from './review-walk.js';

/** What the analysis board needs of a finished review, so it is not computed twice. */
export interface KeptGrade { readonly ply: number; readonly uci: string; readonly grade: string; readonly evaluation: Evaluation }

const KEY = 'morphy.reviewed';

export function keepReview(doc: Document, gameId: string, review: GameReviewResponse): void {
  const moves: KeptGrade[] = review.moves.map((move) =>
    ({ ply: move.ply, uci: move.move, grade: move.classification, evaluation: whiteEvaluation(move, true) }));
  // Only the last review is kept: this is a hand-over between two pages, not a cache.
  try { doc.defaultView?.sessionStorage.setItem(KEY, JSON.stringify({ gameId, moves })); } catch { /* graded again there */ }
}

export function keptReview(doc: Document, gameId: string): readonly KeptGrade[] {
  try {
    const kept = JSON.parse(doc.defaultView?.sessionStorage.getItem(KEY) ?? 'null') as { gameId: string; moves: KeptGrade[] } | null;
    return kept?.gameId === gameId && Array.isArray(kept.moves) ? kept.moves : [];
  } catch { return []; }
}
