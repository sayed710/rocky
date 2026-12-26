/** What the profile says about one rating pool of a player, worked out from the rated games in it (ADR-0186). */
import type { RatedGameRow } from '@chess-platform/persistence';

/** Up to this many games each one is a point of the graph; beyond it, the last game of each day is. */
const EVERY_GAME = 300;

type Outcome = 'win' | 'draw' | 'loss';
const outcomeOf = ({ score }: RatedGameRow): Outcome => (score === 1 ? 'win' : score === 0 ? 'loss' : 'draw');

/** The win against the strongest opponent. */
export const bestWin = (games: readonly RatedGameRow[]): RatedGameRow | null =>
  games.reduce<RatedGameRow | null>((top, game) => (game.score === 1 && game.opponentRating > (top?.opponentRating ?? -Infinity) ? game : top), null);

/** `games` is oldest first and never empty. `bestWinOver` is the handle of whom {@link bestWin} beat. */
export function ratingStats(games: readonly RatedGameRow[], bestWinOver: string | null) {
  const last = games.at(-1)!;
  const record = (of: readonly RatedGameRow[]) => ({
    wins: of.filter((game) => game.score === 1).length,
    draws: of.filter((game) => game.score === 0.5).length,
    losses: of.filter((game) => game.score === 0).length,
  });
  const endings = (of: Outcome): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const game of games) if (outcomeOf(game) === of && game.termination) counts[game.termination] = (counts[game.termination] ?? 0) + 1;
    return counts;
  };
  const moment = (game: RatedGameRow) => ({ rating: game.rating, at: game.at.toISOString(), gameId: game.gameId });
  const longest = { win: 0, draw: 0, loss: 0 };
  let run = 0;
  games.forEach((game, i) => {
    const outcome = outcomeOf(game);
    run = i > 0 && outcomeOf(games[i - 1]!) === outcome ? run + 1 : 1;
    longest[outcome] = Math.max(longest[outcome], run);
  });
  const best = bestWin(games);
  const day = (game: RatedGameRow): string => game.at.toISOString().slice(0, 10);
  const shown = games.length <= EVERY_GAME ? games : games.filter((game, i) => i === games.length - 1 || day(game) !== day(games[i + 1]!));

  return {
    games: games.length,
    points: shown.map((game) => ({ at: game.at.toISOString(), rating: game.rating })),
    highest: moment(games.reduce((top, game) => (game.rating > top.rating ? game : top))),
    lowest: moment(games.reduce((low, game) => (game.rating < low.rating ? game : low))),
    white: record(games.filter((game) => game.white)),
    black: record(games.filter((game) => !game.white)),
    longestWinStreak: longest.win,
    longestLossStreak: longest.loss,
    current: { outcome: outcomeOf(last), games: run },
    averageOpponent: games.reduce((sum, game) => sum + game.opponentRating, 0) / games.length,
    bestWin: best && { gameId: best.gameId, at: best.at.toISOString(), rating: best.opponentRating, handle: bestWinOver },
    wonBy: endings('win'),
    lostBy: endings('loss'),
  };
}
