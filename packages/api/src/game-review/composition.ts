import { createMistakePrediction } from '../analysis/composition.js';
import type { AnalysisPort } from '../analysis/service.js';
import { VARIANTS } from '../domain.js';
import { BundledOpeningDatabase } from '@chess-platform/ai-features';
import type { RatingsRepository } from '@chess-platform/persistence';
import type { Logger } from '../ports/logger.js';
import type { GameReviewRatings } from './accuracy.js';
import type { FinishedGameForReview, FinishedGameReviewArchive } from './finished-game-review.js';
import { GameReviewService } from './service.js';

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
  const rows = await ratings.getMany([white, black].map((userId) => ({ userId, variant, speed })));
  const ratingOf = (userId: string): number | null => rows.find((row) => row.userId === userId)?.rating ?? null;
  return { white: ratingOf(white), black: ratingOf(black) };
}
