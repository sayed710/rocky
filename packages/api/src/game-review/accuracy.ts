import type { Color } from '@chess-platform/core';
import type { MistakePredictionOutcome } from '../analysis/mistake-prediction-service.js';
import {
  classifyGameReviewMove,
  expectedPointsLoss,
  offersMaterial,
  summarizeGameReview,
  type GameReviewClassification,
  type GameReviewSummary,
  type ReviewAlternative,
} from './classification.js';
import type { FinishedGameForReview } from './finished-game-review.js';

/** Both players' ratings in the pool the game belongs to; `null` for a player without one. */
export interface GameReviewRatings {
  readonly white: number | null;
  readonly black: number | null;
}

/** What the engine established about one played move, before anything is concluded from it. */
export interface AssessedMove {
  readonly ply: number;
  readonly san: string;
  readonly move: string;
  readonly fenBefore: string;
  readonly assessment: MistakePredictionOutcome;
  /** The runner-up line of the pre-move search. Missing from checkpoints stored before it was kept. */
  readonly alternative?: ReviewAlternative | null;
}

/** A single assessed player move with everything the review concludes from it. */
export interface GameReviewMove extends AssessedMove {
  readonly classification: GameReviewClassification;
  /** 0-100, how much of the mover's winning chances the move kept. */
  readonly accuracy: number;
  /** The mover's expected points, 0-1, before the move and after it. */
  readonly winBefore: number;
  readonly winAfter: number;
  /** Thinking time, and what the mover's clock showed after the move. */
  readonly moveTimeMs?: number;
  readonly clockMs?: number;
}

export type GamePhase = 'opening' | 'middlegame' | 'endgame';

/** One side of a reviewed game. `null` means there was too little to measure honestly. */
export interface GameReviewPlayer {
  readonly rating: number | null;
  readonly accuracy: number | null;
  readonly gameRating: number | null;
  readonly phases: Readonly<Record<GamePhase, number | null>>;
  readonly summary: GameReviewSummary;
}

/** The known opening the game followed, and the last ply that was still theory. */
export interface GameReviewOpening {
  readonly eco: string;
  readonly name: string;
  readonly ply: number;
}

export interface GameReviewInsights {
  readonly moves: readonly GameReviewMove[];
  readonly summary: GameReviewSummary;
  readonly players: { readonly white: GameReviewPlayer | null; readonly black: GameReviewPlayer | null };
}

const UNKNOWN_RATING = 1500;
const OPENING_PLIES = 20;
const ENDGAME_MATERIAL = 13;
const MIN_MOVES_FOR_GAME_RATING = 10;

/**
 * Expected points (0-1) of an evaluation for a player of `rating`; a stronger player converts the
 * same advantage more often. The slope 0.0055 near 2300 was calibrated on observed games; the lower
 * end and the straight line between them are our own design choice.
 */
export function expectedPoints(kind: 'cp' | 'mate', value: number, rating: number | null): number {
  if (kind === 'mate') return value > 0 ? 1 : 0;
  const position = clamp(((rating ?? UNKNOWN_RATING) - 600) / (2400 - 600), 0, 1);
  const slope = 0.003 + position * (0.0055 - 0.003);
  return 1 / (1 + Math.exp(-slope * value));
}

/**
 * Per-move accuracy, unrounded, from the expected points (0-1) the move lost.
 *
 * Adapted from Lichess's published Accuracy% method (https://lichess.org/page/accuracy): the scale
 * and offset, 103.1668 and 3.1669, are theirs; the slope, -0.065, is ours.
 */
export function moveAccuracy(loss: number): number {
  return clamp(103.1668 * Math.exp(-0.065 * loss * 100) - 3.1669, 0, 100);
}

/**
 * Accuracy of a set of moves, unrounded: halfway between the arithmetic and the harmonic mean, so
 * that one blunder costs more than its share. Zeros count as 1 in the harmonic mean, which would
 * otherwise be zero for the whole set.
 *
 * Averaging a mean with the harmonic mean follows the same Lichess method, which weights its first
 * mean by the volatility of the position; ours is a plain arithmetic mean.
 */
export function combinedAccuracy(accuracies: readonly number[]): number | null {
  if (accuracies.length === 0) return null;
  const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
  const arithmetic = sum(accuracies) / accuracies.length;
  const harmonic = accuracies.length / sum(accuracies.map((accuracy) => 1 / Math.max(accuracy, 1)));
  return (arithmetic + harmonic) / 2;
}

/**
 * Estimated playing strength in one game: 30 points for each accuracy point above or below 80,
 * around the player's own rating. Calibrated on only 6 observed samples, with an error of about 90
 * points, hence the rounding to 50.
 */
export function estimateGameRating(rating: number, accuracy: number): number {
  return clamp(Math.round((rating + 30 * (accuracy - 80)) / 50) * 50, 100, 3200);
}

/**
 * The phase each ply was played in. The endgame starts at the first position where both sides
 * together have at most 13 points of pieces (queen 9, rook 5, minor 3; no pawns or kings), and
 * never ends. Before it, the opening lasts until ply 20, or longer while the game is in book.
 */
export function gamePhases(
  positions: readonly { readonly ply: number; readonly fenBefore: string }[],
  bookPly: number,
): (ply: number) => GamePhase {
  const endgame = positions.find(({ fenBefore }) => pieceMaterial(fenBefore) <= ENDGAME_MATERIAL);
  const endgamePly = endgame?.ply ?? Infinity;
  const lastOpeningPly = Math.max(bookPly, OPENING_PLIES);
  return (ply) => {
    if (ply >= endgamePly) return 'endgame';
    return ply <= lastOpeningPly ? 'opening' : 'middlegame';
  };
}

/**
 * Everything a review concludes from the engine's evidence: labels, accuracy and both players.
 *
 * Always derived from the whole list of assessed moves, never read back from it, so a review that
 * was continued from an older checkpoint gets one policy and one rating from first move to last.
 */
export function reviewInsights(input: {
  readonly game: FinishedGameForReview;
  readonly moves: readonly AssessedMove[];
  readonly ratings: GameReviewRatings;
  readonly bookPly: number;
  readonly isPartial: boolean;
}): GameReviewInsights {
  const { game, ratings, bookPly } = input;
  const played = new Map(game.moves.map((move) => [move.ply, move]));
  const wins = new Map(input.moves.map((move) => [move.ply, expectedPointsAround(move, ratings)]));

  const conclude = (move: AssessedMove): GameReviewMove => {
    const { winBefore, winAfter, winAlternative } = wins.get(move.ply)!;
    const opponentMove = played.get(move.ply - 1);
    const isBook = move.ply <= bookPly;
    // Mating is as good as it gets, even when the engine had another mate in mind.
    const isBest = move.assessment.bestMove === move.assessment.move
      || (move.assessment.after.kind === 'terminal' && winAfter === 1);
    const classification = classifyGameReviewMove({
      isBook,
      isBest,
      offeredMaterial: offersMaterial(move.fenBefore, move.move, game.variant),
      isRecapture: opponentMove !== undefined && opponentMove.san.includes('x')
        && opponentMove.uci.slice(2, 4) === move.move.slice(2, 4),
      winBefore,
      winAfter,
      winAlternative,
      // The mover's own previous move led to the very position the opponent then moved from, so this
      // works whether or not the opponent's moves were reviewed too.
      winBeforeOpponentMove: wins.get(move.ply - 2)?.winAfter ?? null,
    });
    // The two searches behind a best move never agree to the centipawn; that wobble is not a loss.
    const accuracy = isBook || isBest ? 100 : moveAccuracy(expectedPointsLoss({ winBefore, winAfter }));
    const { moveTimeMs, clockMs } = played.get(move.ply) ?? {};
    return {
      ...move, classification, accuracy, winBefore, winAfter,
      ...(moveTimeMs === undefined ? {} : { moveTimeMs }),
      ...(clockMs === undefined ? {} : { clockMs }),
    };
  };

  const moves = input.moves.map(conclude);
  const phaseOf = gamePhases(game.moves, bookPly);
  const player = (color: Color): GameReviewPlayer | null =>
    playerInsights(
      moves.filter((move) => moverOf(move) === color),
      color === 'w' ? ratings.white : ratings.black,
      phaseOf,
      input.isPartial,
    );

  return {
    moves: moves.map((move) => ({ ...move, accuracy: roundToTenth(move.accuracy) })),
    summary: summarizeGameReview(moves),
    players: { white: player('w'), black: player('b') },
  };
}

/** One side's totals from its unrounded moves, or `null` when none of them was reviewed. */
function playerInsights(
  moves: readonly GameReviewMove[],
  rating: number | null,
  phaseOf: (ply: number) => GamePhase,
  isPartial: boolean,
): GameReviewPlayer | null {
  const accuracy = combinedAccuracy(moves.map((move) => move.accuracy));
  if (accuracy === null) return null;
  const phaseAccuracy = (phase: GamePhase): number | null => {
    const value = combinedAccuracy(
      moves.filter((move) => phaseOf(move.ply) === phase).map((move) => move.accuracy),
    );
    return value === null ? null : roundToTenth(value);
  };
  const canEstimate = rating !== null && !isPartial && moves.length >= MIN_MOVES_FOR_GAME_RATING;
  return {
    rating,
    accuracy: roundToTenth(accuracy),
    gameRating: canEstimate ? estimateGameRating(rating, accuracy) : null,
    phases: {
      opening: phaseAccuracy('opening'),
      middlegame: phaseAccuracy('middlegame'),
      endgame: phaseAccuracy('endgame'),
    },
    summary: summarizeGameReview(moves),
  };
}

/** The mover's expected points before the move, after it, and after the runner-up instead. */
function expectedPointsAround(
  { assessment, alternative, ...move }: AssessedMove,
  ratings: GameReviewRatings,
): { winBefore: number; winAfter: number; winAlternative: number | null } {
  const mover = moverOf(move);
  const rating = mover === 'w' ? ratings.white : ratings.black;
  const { before, after } = assessment;
  // Every evaluation here, the runner-up's included, is already from the mover's side of the board.
  return {
    winBefore: expectedPoints(before.evalKind, before.evalValue, rating),
    winAfter: after.kind === 'terminal'
      ? resultPoints(after.result, mover)
      : expectedPoints(after.evalKind, after.evalValue, rating),
    winAlternative: alternative && alternative.move !== assessment.move
      ? expectedPoints(alternative.evaluation.kind, alternative.evaluation.value, rating)
      : null,
  };
}

/** Points a finished game gave the player of `mover`. */
function resultPoints(result: '1-0' | '0-1' | '1/2-1/2', mover: Color): number {
  if (result === '1/2-1/2') return 0.5;
  return (result === '1-0') === (mover === 'w') ? 1 : 0;
}

/** The side to move in the position a move was played from. */
function moverOf(move: { readonly fenBefore: string }): Color {
  return move.fenBefore.split(' ')[1] === 'b' ? 'b' : 'w';
}

/** Both sides' pieces in points, without pawns and kings. A crazyhouse pocket counts too. */
function pieceMaterial(fen: string): number {
  const points: Readonly<Record<string, number>> = { q: 9, r: 5, b: 3, n: 3 };
  const placement = fen.split(' ')[0] ?? '';
  return [...placement.toLowerCase()].reduce((total, piece) => total + (points[piece] ?? 0), 0);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}
