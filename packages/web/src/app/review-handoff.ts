import type { GameReviewResponse, OutsideGameReviewRequest } from '../api/models.js';
import type { Evaluation } from './eval-bar.js';
import { whiteEvaluation } from './review-walk.js';

/** What the analysis board needs of a finished review, so it is not computed twice. */
export interface KeptGrade { readonly ply: number; readonly uci: string; readonly grade: string; readonly evaluation: Evaluation }

const KEY = 'morphy.reviewed';
const OUTSIDE_KEY = 'morphy.reviewed-outside';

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

/** The last full review of a game played elsewhere, so a reload does not ask the engine again. */
export function keepOutsideReview(doc: Document, request: OutsideGameReviewRequest, review: GameReviewResponse): void {
  try { doc.defaultView?.sessionStorage.setItem(OUTSIDE_KEY, JSON.stringify({ request, review })); } catch { /* asked for again */ }
}

export function keptOutsideReview(doc: Document, request: OutsideGameReviewRequest): GameReviewResponse | null {
  try {
    const kept = JSON.parse(doc.defaultView?.sessionStorage.getItem(OUTSIDE_KEY) ?? 'null') as { request: unknown; review: GameReviewResponse } | null;
    return kept && JSON.stringify(kept.request) === JSON.stringify(request) ? kept.review : null;
  } catch { return null; }
}
