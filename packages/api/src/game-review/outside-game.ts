import { Position, validateFen, type Variant } from '@chess-platform/core';
import { HttpError } from '../http/errors.js';
import { uuidOf } from '../ports/ids.js';
import type { GameReviewRatings } from './accuracy.js';
import type { FinishedGameForReview, FinishedGameReviewMove } from './finished-game-review.js';

/** Longer than any game people finish; the engine works on every one of these moves. */
export const MAX_OUTSIDE_PLIES = 600;

/** A game played somewhere else, as the reader handed it over. Only an unfinished review of it is kept, for ten minutes. */
export interface OutsideGame {
  readonly variant: Variant;
  /** Where the game began, when that is not the usual start. */
  readonly fen?: string;
  readonly moves: readonly string[];
  readonly result: FinishedGameForReview['result'];
  /** The side the reader played, or null for somebody else's game. */
  readonly playerColor: 'white' | 'black' | null;
  readonly ratings: GameReviewRatings;
}

/** The same game once {@link outsideGameForReview} has played it out. */
export type ReplayedOutsideGame = Pick<OutsideGame, 'playerColor' | 'ratings'> & { readonly game: FinishedGameForReview };

/** Play the moves out by the rules. Throws a validation error at the first one that is not legal. */
export function outsideGameForReview(outside: OutsideGame): FinishedGameForReview {
  let position = startOf(outside);
  const moves: FinishedGameReviewMove[] = [];
  for (const uci of outside.moves) {
    const move = position.legalMoves().find((legal) => position.toUci(legal) === uci);
    if (!move) throw HttpError.validation('illegal move', { moves: `move ${moves.length + 1} is not legal` });
    moves.push({ ply: moves.length + 1, uci, san: position.toSan(move), by: position.turn, fenBefore: position.fen() });
    position = position.play(move);
  }
  const status = position.status();
  return {
    // The same game has the same id, which is what ties the batches of one review together.
    gameId: uuidOf(JSON.stringify([outside.variant, outside.fen, outside.moves, outside.result, outside.playerColor, outside.ratings])),
    variant: outside.variant,
    speed: 'rapid',
    white: 'outside:white',
    black: 'outside:black',
    result: outside.result,
    termination: status.over ? status.reason : 'unknown',
    moves,
  };
}

function startOf({ fen, variant }: OutsideGame): Position {
  if (fen === undefined) return Position.initial(variant);
  try {
    validateFen(fen, variant);
    return Position.fromFen(fen, variant);
  } catch {
    throw HttpError.validation('invalid position', { fen: 'invalid position' });
  }
}
