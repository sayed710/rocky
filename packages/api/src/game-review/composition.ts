import { createMistakePrediction } from '../analysis/composition.js';
import type { AnalysisPort } from '../analysis/service.js';
import { VARIANTS } from '../domain.js';
import { BundledOpeningDatabase } from '@chess-platform/ai-features';
import type { RatingsRepository } from '@chess-platform/persistence';
import type { Logger } from '../ports/logger.js';
import type { GameReviewRatings } from './accuracy.js';
import type { FinishedGameForReview, FinishedGameReviewArchive } from './finished-game-review.js';
import { GameReviewService } from './service.js';

/** Ratings only refine a finished review, so it waits this long for them and then does without. */
export const RATINGS_DEADLINE_MS = 2_000;

/** Compose post-game review over the one production analysis subsystem. */
export function createGameReview(
  analysis: AnalysisPort,
  archive: FinishedGameReviewArchive,
  ratings: Pick<RatingsRepository, 'getMany'>,
  logger: Logger,
): GameReviewService | undefined {
  const service = new GameReviewService({
    analysis,
    archive,
    createMoveAssessment: createMistakePrediction,
    openingDatabase: new BundledOpeningDatabase(),
    playerRatings: async (game) => {
      try {
        return await poolRatings(game, ratings);
      } catch (error) {
        logger.warn('game review ratings unavailable; reviewing without them', {
          gameId: game.gameId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
  });
  return VARIANTS.some((variant) => service.supportsVariant(variant)) ? service : undefined;
}

/** Read both players' current ratings in the game's own pool; a missing row stays unknown. */
async function poolRatings(
  game: FinishedGameForReview,
  ratings: Pick<RatingsRepository, 'getMany'>,
): Promise<GameReviewRatings> {
  const { white, black, variant, speed } = game;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('ratings read timed out')), RATINGS_DEADLINE_MS);
  });
  // ponytail: the abandoned query is not cancelled, so it keeps its connection until the database
  // answers, like any other read on this pool. Give the pool a statement timeout if that matters.
  const read = ratings.getMany([white, black].map((userId) => ({ userId, variant, speed })));
  const rows = await Promise.race([read, late]).finally(() => clearTimeout(timer));
  const ratingOf = (userId: string): number | null => rows.find((row) => row.userId === userId)?.rating ?? null;
  return { white: ratingOf(white), black: ratingOf(black) };
}
