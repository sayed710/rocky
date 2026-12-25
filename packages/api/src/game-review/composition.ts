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

/** Compose post-game review over the one production analysis subsystem, using all `concurrency` of its workers. */
export function createGameReview(
  analysis: AnalysisPort,
  archive: FinishedGameReviewArchive,
  ratings: Pick<RatingsRepository, 'getMany'>,
  logger: Logger,
  concurrency?: number,
): GameReviewService | undefined {
  const readRatings = boundedRead(ratings);
  const service = new GameReviewService({
    analysis,
    archive,
    ...(concurrency !== undefined ? { concurrency } : {}),
    createMoveAssessment: createMistakePrediction,
    openingDatabase: new BundledOpeningDatabase(),
    playerRatings: async (game) => {
      try {
        return await poolRatings(game, readRatings);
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

/**
 * The ratings read with a time limit. A read given up on is not cancelled and keeps its connection,
 * so no new one starts until the database has answered every such read.
 */
function boundedRead(ratings: Pick<RatingsRepository, 'getMany'>): RatingsRepository['getMany'] {
  let stalled = 0;
  return async (requested) => {
    if (stalled > 0) throw new Error('an earlier ratings read is still stalled');
    const read = ratings.getMany(requested);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        stalled += 1;
        const settled = (): void => { stalled -= 1; };
        read.then(settled, settled);
        reject(new Error('ratings read timed out'));
      }, RATINGS_DEADLINE_MS);
    });
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
  };
}

/** Read both players' current ratings in the game's own pool; a missing row stays unknown. */
async function poolRatings(
  game: FinishedGameForReview,
  readRatings: RatingsRepository['getMany'],
): Promise<GameReviewRatings> {
  const { white, black, variant, speed } = game;
  const rows = await readRatings([white, black].map((userId) => ({ userId, variant, speed })));
  const ratingOf = (userId: string): number | null => rows.find((row) => row.userId === userId)?.rating ?? null;
  return { white: ratingOf(white), black: ratingOf(black) };
}
