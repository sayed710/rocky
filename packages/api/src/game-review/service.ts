import type { MoveUci, OpeningDatabase } from '@chess-platform/ai-features';
import { JobPriority, type EngineResult } from '@chess-platform/engine';
import { isEngineGamePlayers } from '@chess-platform/game';
import type { AnalysisOutcome, AnalysisPort, AnalyzeInput } from '../analysis/service.js';
import { LimitedAnalysis } from '../analysis/limited-analysis.js';
import type { RequestedAnalysisLimits } from '../analysis/limits.js';
import type {
  MistakePredictionInput,
  MistakePredictionOutcome,
} from '../analysis/mistake-prediction-service.js';
import { RequestScopedAnalysis } from '../coach/request-scoped-analysis.js';
import { HttpError } from '../http/errors.js';
import type { FinishedGameForReview, FinishedGameReviewArchive } from './finished-game-review.js';
import {
  reviewInsights,
  type AssessedMove,
  type GameReviewInsights,
  type GameReviewOpening,
  type GameReviewRatings,
} from './accuracy.js';
import type { ReviewAlternative } from './classification.js';
import { outsideGameForReview, type OutsideGame } from './outside-game.js';

/** Engine-work ceiling for one request within a review, independent of client connection lifetime. */
export const DEFAULT_GAME_REVIEW_DEADLINE_MS = 120_000;

/** Exact evidence policy required to compare the played move with one alternative. */
export const GAME_REVIEW_ANALYSIS_LIMITS = { multiPv: 2 } as const satisfies RequestedAnalysisLimits;

/** A game holds many positions, so each gets half the time a single analysed position does. */
const REVIEW_MOVETIME_MS = 500;

/** Moves reviewed by one request, so a slow engine still reports progress. */
const REVIEW_BATCH_SIZE = 16;

/**
 * Every search of one review, under the review's own policy. The position after a move is the
 * position before the next one, so asking both questions the same way answers both with one search.
 * A review is long work, so its searches let anyone watching a live evaluation go first.
 */
class ReviewAnalysis extends RequestScopedAnalysis {
  override analyze(input: AnalyzeInput): Promise<AnalysisOutcome> {
    return super.analyze({ ...input, ...GAME_REVIEW_ANALYSIS_LIMITS, movetimeMs: REVIEW_MOVETIME_MS, priority: JobPriority.Batch });
  }
}

/** Pluggable adapter that predicts whether a move was a mistake given engine evidence. */
export interface MoveAssessmentService {
  /**
   * Assess one played move from request-scoped evidence.
   *
   * When supplied, `onAccepted` runs after the adapter's validation and before any engine work it
   * owns; Game Review omits it because the outer review request already owns quota admission.
   */
  predict(
    input: MistakePredictionInput,
    onAccepted?: () => Promise<void>,
  ): Promise<MistakePredictionOutcome>;
}

/**
 * A stored pre-#127 atomic move that today's rules reject and no engine can assess (#127).
 */
export type GameReviewCutoffReason = 'historical_move' | 'move_limit';

/**
 * The complete outcome of one engine-grounded player review.
 *
 * Discriminated on `isPartial`: when false every one of the player's moves was analysed; when true
 * `cutoffReason` names why some were not.
 */
export type GameReviewOutcome = GameReviewInsights & {
  readonly gameId: string;
  readonly variant: string;
  /** The side the reader played, or `null` for a game between two engines. */
  readonly playerColor: 'white' | 'black' | null;
  readonly result: '1-0' | '0-1' | '1/2-1/2';
  readonly termination: string;
  readonly opening: GameReviewOpening | null;
  readonly totalPlayerMoves: number;
  readonly analyzedPlayerMoves: number;
} & (
  | { readonly isPartial: false; readonly cutoffReason?: never }
  | { readonly isPartial: true; readonly cutoffReason: GameReviewCutoffReason }
);

/** Construction-time wiring for {@link GameReviewService}. */
export interface GameReviewServiceOptions {
  readonly archive: FinishedGameReviewArchive;
  readonly analysis: AnalysisPort;
  /** Built over the request-scoped analysis port, never the shared library Coach. */
  readonly createMoveAssessment: (analysis: AnalysisPort) => MoveAssessmentService;
  /** The bounded bundled book marks only a known opening prefix; it never invents opening theory. */
  readonly openingDatabase?: OpeningDatabase;
  /** Both players' ratings in the game's pool. A review survives its failure with unknown ratings. */
  readonly playerRatings?: (game: FinishedGameForReview) => Promise<GameReviewRatings>;
  /** Injectable only for deterministic tests; production owns the default ceiling. */
  readonly deadlineMs?: number;
  /** Positions searched at once, over all the reviews in progress. One when omitted. */
  readonly concurrency?: number;
}

/**
 * Produces a player's engine-grounded review only after a game is durable and over.
 *
 * Review all eligible moves in archive order, under a single engine deadline.
 * A cancelled or unavailable engine operation fails the
 * request, so callers never mistake an interrupted engine run for an assessment.
 */
export class GameReviewService {
  private readonly archive: FinishedGameReviewArchive;
  private readonly analysis: AnalysisPort;
  private readonly createMoveAssessment: (analysis: AnalysisPort) => MoveAssessmentService;
  private readonly openingDatabase: OpeningDatabase | undefined;
  private readonly playerRatings: GameReviewServiceOptions['playerRatings'];
  private readonly deadlineMs: number;
  private readonly concurrency: number;

  /** Configure the authoritative archive, exact engine policy, and bounded execution deadline. */
  constructor(options: GameReviewServiceOptions) {
    this.archive = options.archive;
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.analysis = new LimitedAnalysis(options.analysis, this.concurrency);
    this.createMoveAssessment = options.createMoveAssessment;
    this.openingDatabase = options.openingDatabase;
    this.playerRatings = options.playerRatings;
    this.deadlineMs = options.deadlineMs ?? DEFAULT_GAME_REVIEW_DEADLINE_MS;
    if (!Number.isFinite(this.deadlineMs) || this.deadlineMs <= 0) {
      throw new RangeError('game review deadline must be a positive finite number');
    }
  }

  /** Whether this deployment can run the review's exact evidence policy for `variant`. */
  supportsVariant(variant: string): boolean {
    return this.analysis.canSatisfyLimits(GAME_REVIEW_ANALYSIS_LIMITS)
      && this.analysis.supportsMultiPv(variant, GAME_REVIEW_ANALYSIS_LIMITS.multiPv);
  }

  /**
   * Produce one ownership-checked, quota-admitted review.
   *
   * `onAccepted` runs exactly once after ownership, variant, and non-empty-game validation but
   * before engine work. Review every eligible move.
   * cancellation or deadline failures return no interrupted engine result.
   */
  async review(
    input: { readonly batch?: { previous: GameReviewOutcome | undefined }; readonly both?: boolean; readonly gameId: string; readonly userId: string; readonly signal: AbortSignal;
      /** Review this game, played elsewhere, instead of one from the archive. */ readonly outside?: OutsideGame },
    onAccepted: () => Promise<void>,
  ): Promise<GameReviewOutcome> {
    throwIfReviewCancelled(input.signal);
    const { outside } = input;
    const game = outside ? outsideGameForReview(outside) : await this.archive.finishedGameForReview(input.gameId);
    if (!game || game.gameId !== input.gameId) throw HttpError.notFound('completed game not found');

    const playerColor = outside ? outside.playerColor : playerColorFor(game, input.userId);
    if (playerColor === undefined) throw HttpError.notFound('completed game not found');

    if (!this.supportsVariant(game.variant)) {
      throw HttpError.validation('unsupported variant', { variant: 'unsupported variant' });
    }

    const moves = input.both || playerColor === null ? game.moves : game.moves.filter((move) => move.by === (playerColor === 'white' ? 'w' : 'b'));
    if (moves.length === 0) throw HttpError.validation('game has no moves to review');

    const totalPlayerMoves = moves.length;
    // Legacy atomic moves no longer accepted by today's rules cannot be scored.
    const analyzedMoves = moves.filter((move) => move.historical !== true);
    const cutoffReason: GameReviewCutoffReason | null =
      analyzedMoves.length < totalPlayerMoves ? 'historical_move' : null;

    // Archive/ownership/length validation is complete before quota is spent. One accepted review
    // consumes one quota unit even though it contains several fixed-policy engine assessments.
    throwIfReviewCancelled(input.signal);
    await onAccepted();

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.deadlineMs);

    try {
      const reviewSignal = AbortSignal.any([input.signal, deadline.signal]);
      const scoped = new ReviewAnalysis(this.analysis, reviewSignal);
      const assessor = this.createMoveAssessment(scoped);
      const previous = input.batch?.previous;
      if (previous && (previous.totalPlayerMoves !== totalPlayerMoves || previous.playerColor !== playerColor ||
          previous.gameId !== game.gameId || previous.variant !== game.variant)) {
        throw HttpError.conflict('review identity changed');
      }
      // Only the evidence is carried over; a checkpoint's own labels may follow an older policy.
      const reviewed: AssessedMove[] = previous ? [...previous.moves] : [];
      const start = reviewed.length;
      const startedAt = Date.now();
      const queue = analyzedMoves.slice(start, input.batch ? start + REVIEW_BATCH_SIZE : undefined);
      for (const [index, move] of queue.entries()) {
        // Legacy clients cannot submit a cursor. Return the partial result while
        // there is still budget to serialize it instead of losing all the moves.
        if (!input.batch && reviewed.length && Date.now() - startedAt >= this.deadlineMs * 0.75) break;
        // Bound each round trip and keep progress even on a slow engine.
        if (input.batch && reviewed.length > start &&
            Date.now() - startedAt >= this.deadlineMs / 2) break;
        throwIfReviewCancelled(input.signal, deadline.signal);
        // Ask for this position, then keep every worker busy on the ones this loop reaches next. A
        // failure is reported when it does reach them.
        for (const next of queue.slice(index, index + 1 + this.concurrency)) {
          scoped.analyze({ fen: next.fenBefore, variant: game.variant }).catch(() => {});
        }
        // Passing this evidence into the predictor preserves the normal mistake verdict while
        // avoiding a duplicate first search.
        const before = await scoped.analyze({ fen: move.fenBefore, variant: game.variant });
        const assessment = await assessor.predict({
          fen: move.fenBefore,
          variant: game.variant,
          move: move.uci,
          analysisBefore: before.lines,
        });
        throwIfReviewCancelled(input.signal, deadline.signal);
        reviewed.push({
          ply: move.ply,
          san: move.san,
          move: move.uci,
          fenBefore: move.fenBefore,
          assessment,
          alternative: reviewAlternative(before.lines),
        });
      }

      const isUnfinished = reviewed.length < analyzedMoves.length;
      const opening = knownOpening(game, this.openingDatabase);
      const insights = reviewInsights({
        game,
        moves: reviewed,
        ratings: outside?.ratings ?? await this.ratingsFor(game),
        bookPly: opening?.ply ?? 0,
        isPartial: isUnfinished || cutoffReason !== null,
      });
      const base = {
        gameId: game.gameId,
        variant: game.variant,
        playerColor,
        result: game.result,
        termination: game.termination,
        ...insights,
        opening,
        totalPlayerMoves,
        analyzedPlayerMoves: reviewed.length,
      };

      if (isUnfinished) return { ...base, isPartial: true, cutoffReason: 'move_limit' };
      return cutoffReason !== null
        ? { ...base, isPartial: true, cutoffReason }
        : { ...base, isPartial: false };
    } catch (error: unknown) {
      throwIfReviewCancelled(input.signal, deadline.signal);
      throw error;
    } finally {
      clearTimeout(timer);
      // Searches begun ahead of a review that stopped early have no reader left.
      deadline.abort();
    }
  }

  /** Ratings only refine a review, so failing to read them must not lose the engine work behind it. */
  private async ratingsFor(game: FinishedGameForReview): Promise<GameReviewRatings> {
    const unknown: GameReviewRatings = { white: null, black: null };
    if (!this.playerRatings) return unknown;
    try {
      return await this.playerRatings(game);
    } catch {
      return unknown;
    }
  }
}

/** Translate either ownership cancellation source into the stable public service error. */
function throwIfReviewCancelled(client: AbortSignal, deadline?: AbortSignal): void {
  if (client.aborted) throw HttpError.unavailable('game review was cancelled');
  if (deadline?.aborted) throw HttpError.unavailable('game review deadline exceeded');
}

/** Name the known standard opening the game began with, or `null` when no book applies. */
function knownOpening(game: FinishedGameForReview, database: OpeningDatabase | undefined): GameReviewOpening | null {
  if (game.variant !== 'standard' || !database) return null;
  const result = database.lookup(game.moves.map((move) => move.uci as MoveUci));
  if (result.kind !== 'found') return null;
  return { eco: result.entry.eco, name: result.entry.name, ply: result.matchedMoves };
}

/** Select the MultiPV-2 line by identity rather than relying on engine response order. */
function reviewAlternative(lines: readonly EngineResult[]): ReviewAlternative | null {
  const alternative = lines.find((line) => line.multipv === 2);
  const move = alternative?.principalVariation[0];
  if (!alternative || !move) return null;
  return {
    move,
    evaluation: { kind: alternative.evaluation.type, value: alternative.evaluation.value },
  };
}

/**
 * Resolve a participant's color without revealing whether a non-participant's game exists.
 * `null` is a game between two engines, which has no participant to keep it for.
 */
function playerColorFor(game: FinishedGameForReview, userId: string): 'white' | 'black' | null | undefined {
  if (game.white === userId) return 'white';
  if (game.black === userId) return 'black';
  return isEngineGamePlayers(game) ? null : undefined;
}
