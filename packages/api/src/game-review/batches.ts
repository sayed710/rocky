import { HttpError } from '../http/errors.js';
import type { GameReviewOutcome, GameReviewService } from './service.js';

type Input = Parameters<GameReviewService['review']>[0];
type Progress = { next: string; analyzed: number; total: number };
type Pending = { owner: string; result: GameReviewOutcome; timer: ReturnType<typeof setTimeout> };

/** One-use continuations, scoped to a participant, game and choice of sides.
 * No background searches run while a browser is disconnected. */
export class ReviewBatches {
  private readonly pending = new Map<string, Pending>();

  async run(service: GameReviewService, input: Input, cursor: string, charge: () => Promise<void>,
    makeId: () => string): Promise<GameReviewOutcome | Progress> {
    const owner = JSON.stringify([input.userId, input.gameId, !!input.both]);
    const previous = cursor === 'start' ? undefined : this.pending.get(cursor);
    if (cursor !== 'start' && previous?.owner !== owner) {
      throw HttpError.conflict('review continuation expired or invalid');
    }
    if (previous) {
      clearTimeout(previous.timer);
      this.pending.delete(cursor);
    } else if (this.pending.size >= 128) {
      throw HttpError.unavailable('review capacity reached');
    }
    const result = await service.review({
      ...input, batch: { previous: previous?.result },
    }, previous ? async () => {} : charge);
    if (!result.isPartial || result.cutoffReason !== 'move_limit') return result;
    const next = makeId();
    const timer = setTimeout(() => this.pending.delete(next), 10 * 60_000);
    timer.unref();
    this.pending.set(next, { owner, result, timer });
    return { next, analyzed: result.moves.length, total: result.totalPlayerMoves };
  }
}
