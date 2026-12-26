import type { GameSummaryRow, RatingRow, RatingsRepository, UsersRepository } from '@chess-platform/persistence';
import { gameSummaryView, type GameSummaryView } from './presenters';

/** One game's summary with both players named, and rated in the pool the game belongs to. */
export interface GameSummaryWithPlayers extends GameSummaryView {
  readonly whiteHandle: string | null;
  readonly blackHandle: string | null;
  readonly whiteRating: number | null;
  readonly blackRating: number | null;
}

/** Name both seats of each game. A seat with no account behind it, or no rating in the pool of the game, is null. */
export async function gameSummariesWithPlayers(
  games: readonly GameSummaryRow[],
  repos: { readonly users: UsersRepository; readonly ratings: RatingsRepository },
): Promise<GameSummaryWithPlayers[]> {
  const poolKey = (userId: string | null, { variant, speed }: { readonly variant: string; readonly speed: string }): string => `${userId} ${variant} ${speed}`;
  const pools = new Map(games.flatMap((game) => [game.whiteId, game.blackId].flatMap((userId) =>
    (userId === null ? [] : [[poolKey(userId, game), { userId, variant: game.variant, speed: game.speed as RatingRow['speed'] }] as const]))));
  const [users, ratings] = pools.size === 0
    ? [[], []]
    : await Promise.all([repos.users.findByIds([...new Set([...pools.values()].map(({ userId }) => userId))]), repos.ratings.getMany([...pools.values()])]);
  const handles = new Map(users.map((user) => [user.id, user.handle]));
  const byPool = new Map(ratings.map((row) => [poolKey(row.userId, row), row.rating]));
  return games.map((game) => ({
    ...gameSummaryView(game),
    whiteHandle: handles.get(game.whiteId ?? '') ?? null,
    blackHandle: handles.get(game.blackId ?? '') ?? null,
    whiteRating: byPool.get(poolKey(game.whiteId, game)) ?? null,
    blackRating: byPool.get(poolKey(game.blackId, game)) ?? null,
  }));
}
