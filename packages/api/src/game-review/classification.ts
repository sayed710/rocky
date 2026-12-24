import { Position, squareFromName, typeOf } from '@chess-platform/core';
import type { Variant } from '@chess-platform/core';

/** The public, Chess.com-style vocabulary used by Gambit's completed-game review. */
export const GAME_REVIEW_CLASSIFICATIONS = [
  'brilliant',
  'great',
  'best',
  'excellent',
  'good',
  'book',
  'inaccuracy',
  'mistake',
  'miss',
  'blunder',
  'missed_win',
] as const;

export type GameReviewClassification = (typeof GAME_REVIEW_CLASSIFICATIONS)[number];

export type GameReviewSummary = { readonly [K in GameReviewClassification]: number };

export interface ReviewAlternative {
  readonly move: string;
  readonly evaluation: { readonly kind: 'cp' | 'mate'; readonly value: number };
}

/** Every `win` is the mover's expected points, from 0 (lost) to 1 (won). */
export interface GameReviewClassificationEvidence {
  readonly isBook: boolean;
  /** The move is the engine's own first choice. */
  readonly isBest: boolean;
  /** The move leaves a piece to be taken for clearly less than it is worth. */
  readonly offeredMaterial: boolean;
  /** The move takes back on the square where the opponent has just captured. */
  readonly isRecapture: boolean;
  readonly winBefore: number;
  readonly winAfter: number;
  /** The runner-up engine choice from the same pre-move MultiPV search, when it exists. */
  readonly winAlternative: number | null;
  /** The position the opponent had just moved from, when it was evaluated. */
  readonly winBeforeOpponentMove: number | null;
}

const EXCELLENT_LOSS = 0.02;
const GOOD_LOSS = 0.05;
const INACCURACY_LOSS = 0.1;
const MISTAKE_LOSS = 0.2;

/** Outcome classes: losing below the first, winning from the second, equal between them. */
const LOSING_BELOW = 0.45;
const WINNING_FROM = 0.7;

const BRILLIANT_MIN_WIN = 0.5;
const COMPLETELY_WINNING = 0.97;
const GREAT_ALTERNATIVE_GAP = 0.1;
const OPPONENT_ERROR = 0.1;
const MISS_LOSS = 0.1;

/** About +3 thrown away to about +1 or worse for an average player. */
const MISSED_WIN_BEFORE = 0.8;
const MISSED_WIN_AFTER = 0.6;

/** The least net loss, in centipawns, that counts as a sacrifice: a minor for a pawn, or the exchange. */
const SACRIFICE_CP = 200;

/**
 * Turns server-owned engine evidence into a single post-game label.
 *
 * This deliberately does not pretend to be Chess.com's proprietary classifier. The vocabulary is
 * familiar, but every condition below is explicit, fixed, and independent of a browser or player
 * supplied threshold. The precedence is intentional: a known book move does not become a cosmetic
 * "best" label, and `miss` (a gift just offered) comes before `missed_win` (an advantage already
 * held), because the second would otherwise swallow nearly every case of the first.
 */
export function classifyGameReviewMove(input: GameReviewClassificationEvidence): GameReviewClassification {
  const loss = expectedPointsLoss(input);

  if (input.isBook) return 'book';
  if (isBrilliant(input, loss)) return 'brilliant';
  if (input.isBest) return isGreat(input) ? 'great' : 'best';
  if (isMiss(input, loss)) return 'miss';
  if (input.winBefore >= MISSED_WIN_BEFORE && input.winAfter < MISSED_WIN_AFTER) return 'missed_win';
  if (loss < EXCELLENT_LOSS) return 'excellent';
  if (loss < GOOD_LOSS) return 'good';
  if (loss < INACCURACY_LOSS) return 'inaccuracy';
  if (loss < MISTAKE_LOSS) return 'mistake';
  return 'blunder';
}

/** The expected points a move gave away. A search that likes the result better is not a gain. */
export function expectedPointsLoss(move: { readonly winBefore: number; readonly winAfter: number }): number {
  return Math.max(0, move.winBefore - move.winAfter);
}

/** Count labels, keeping every class present so new classifications cannot disappear from responses. */
export function summarizeGameReview(
  moves: readonly { readonly classification: GameReviewClassification }[],
): GameReviewSummary {
  const count = (name: GameReviewClassification): number =>
    moves.filter((move) => move.classification === name).length;
  return Object.fromEntries(GAME_REVIEW_CLASSIFICATIONS.map((name) => [name, count(name)])) as GameReviewSummary;
}

/**
 * A sound sacrifice that was needed: without it the mover was not completely winning anyway.
 *
 * Nearly best is enough on purpose, as in Chess.com's published definition, so `isBest` is not
 * required: https://support.chess.com/en/articles/8572705
 */
function isBrilliant(input: GameReviewClassificationEvidence, loss: number): boolean {
  // Only when the sacrifice is the first choice does the runner-up tell what happens without it.
  const winWithout = input.isBest && input.winAlternative !== null ? input.winAlternative : input.winBefore;
  return input.offeredMaterial
    && loss < EXCELLENT_LOSS
    && input.winAfter >= BRILLIANT_MIN_WIN
    && winWithout < COMPLETELY_WINNING;
}

/** The only move that wins, or that does not lose. Taking straight back is too obvious to praise. */
function isGreat(input: GameReviewClassificationEvidence): boolean {
  return input.winAlternative !== null
    && !input.isRecapture
    && input.winBefore - input.winAlternative >= GREAT_ALTERNATIVE_GAP
    && outcomeClass(input.winBefore) > outcomeClass(input.winAlternative);
}

/** The opponent has just handed over a good position and the mover gave it back without losing. */
function isMiss(input: GameReviewClassificationEvidence, loss: number): boolean {
  return input.winBeforeOpponentMove !== null
    && input.winBefore - input.winBeforeOpponentMove >= OPPONENT_ERROR
    && input.winBefore >= WINNING_FROM
    && loss >= MISS_LOSS
    && input.winAfter >= LOSING_BELOW;
}

/** 0 losing, 1 equal, 2 winning. */
function outcomeClass(win: number): 0 | 1 | 2 {
  if (win < LOSING_BELOW) return 0;
  return win < WINNING_FROM ? 1 : 2;
}

/**
 * Whether the opponent can win material by taking the piece just moved.
 *
 * ponytail: looks at one capture and one recapture on the arrival square, so a piece left hanging
 * elsewhere and long exchanges are not seen; use a full static exchange evaluation if that matters.
 */
export function offersMaterial(fen: string, uci: string, variant: Variant): boolean {
  if ((variant !== 'standard' && variant !== 'chess960') || uci.includes('@')) return false;
  try {
    const before = Position.fromFen(fen, variant);
    const { board } = before.snapshot();
    const to = squareFromName(uci.slice(2, 4));
    const moved = pieceValue(board[squareFromName(uci.slice(0, 2))] ?? null);
    if (moved < 300) return false;
    const given = moved - pieceValue(board[to] ?? null);
    const after = before.play(uci);
    return after.legalMoves().some((capture) => {
      if (capture.to !== to) return false;
      const recaptured = after.play(capture).legalMoves().some((reply) => reply.to === to);
      return given - (recaptured ? pieceValue(capture.piece) : 0) >= SACRIFICE_CP;
    });
  } catch {
    // The durable archive itself is reconstructed from legal events. This defensive branch makes a
    // partially corrupted test/durable record lose only its optional brilliant label, never the
    // complete ownership-safe review that remains engine-grounded.
    return false;
  }
}

/** Map pieces to the coarse material scale used only for sacrifice candidacy. */
function pieceValue(piece: Parameters<typeof typeOf>[0] | null): number {
  if (piece === null) return 0;
  switch (typeOf(piece)) {
    case 'q': return 900;
    case 'r': return 500;
    case 'b':
    case 'n': return 300;
    case 'p': return 100;
    case 'k': return 0;
  }
}
