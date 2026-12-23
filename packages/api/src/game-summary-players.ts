import type { GameSummaryRow, RatingRow, RatingsRepository, UsersRepository } from '@chess-platform/persistence';
import { gameSummaryView, type GameSummaryView } from './presenters';

/** One game's summary with both players named, and rated in the pool the game belongs to. */
export interface GameSummaryWithPlayers extends GameSummaryView {
  readonly whiteHandle: string | null;
  readonly blackHandle: string | null;
  readonly whiteRating: number | null;
  readonly blackRating: number | null;
}

/** Name both seats of a game. A seat with no account behind it, or no rating in this pool, is null. */
export async function gameSummaryWithPlayers(
  game: GameSummaryRow,
  repos: { readonly users: UsersRepository; readonly ratings: RatingsRepository },
): Promise<GameSummaryWithPlayers> {
  const ids = [game.whiteId, game.blackId].filter((id): id is string => id !== null);
  const pools = ids.map((userId) => ({ userId, variant: game.variant, speed: game.speed as RatingRow['speed'] }));
  const [users, ratings] = ids.length === 0
    ? [[], []]
    : await Promise.all([repos.users.findByIds(ids), repos.ratings.getMany(pools)]);
  const handles = new Map(users.map((user) => [user.id, user.handle]));
  const byUser = new Map(ratings.map((row) => [row.userId, row.rating]));
  return {
    ...gameSummaryView(game),
    whiteHandle: handles.get(game.whiteId ?? '') ?? null,
    blackHandle: handles.get(game.blackId ?? '') ?? null,
    whiteRating: byUser.get(game.whiteId ?? '') ?? null,
    blackRating: byUser.get(game.blackId ?? '') ?? null,
  };
}
