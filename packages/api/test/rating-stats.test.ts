import test from 'node:test';
import assert from 'node:assert/strict';
import type { RatedGameRow } from '@chess-platform/persistence';
import { bestWin, ratingStats } from '../src/rating-stats.js';
import { DEFAULT_RATE_LIMIT } from '../src/config.js';
import { startHarness } from './helpers.js';

const DAY = 86_400_000;
const START = Date.parse('2026-01-01T12:00:00.000Z');
/** `results` like 'WLD': one game a day by default, colours in turn, one rating point up or down each. */
function played(results: string, gap = DAY, over: Partial<RatedGameRow> = {}): RatedGameRow[] {
  let rating = 1500;
  return [...results].map((result, i) => {
    rating += result === 'W' ? 10 : result === 'L' ? -10 : 0;
    return {
      gameId: `g${i}`, at: new Date(START + i * gap), white: i % 2 === 0, score: result === 'W' ? 1 : result === 'L' ? 0 : 0.5, rating,
      opponentId: `p${i}`, opponentRating: 1400 + i * 10, termination: result === 'D' ? 'agreement' : result === 'W' ? 'checkmate' : 'timeout', ...over,
    };
  });
}

test('the statistics of a pool add up', () => {
  const games = played('WWWLLDWL');
  const stats = ratingStats(games, 'Rana');
  assert.equal(stats.games, 8);
  assert.deepEqual(stats.highest, { rating: 1530, at: new Date(START + 2 * DAY).toISOString(), gameId: 'g2' });
  assert.deepEqual([stats.lowest.rating, stats.lowest.gameId], [1510, 'g0'], 'the first time, when it happened more than once');
  assert.deepEqual([stats.white, stats.black], [{ wins: 3, draws: 0, losses: 1 }, { wins: 1, draws: 1, losses: 2 }]);
  assert.deepEqual([stats.longestWinStreak, stats.longestLossStreak, stats.current], [3, 2, { outcome: 'loss', games: 1 }]);
  assert.equal(stats.averageOpponent, 1435);
  assert.deepEqual([stats.bestWin!.gameId, stats.bestWin!.rating, stats.bestWin!.handle], ['g6', 1460, 'Rana']);
  assert.deepEqual([stats.wonBy, stats.lostBy], [{ checkmate: 4 }, { timeout: 3 }]);
  assert.equal(stats.points.length, 8);
});

test('someone who never won has no best win', () => {
  const games = played('LL');
  assert.equal(bestWin(games), null);
  const stats = ratingStats(games, null);
  assert.deepEqual([stats.bestWin, stats.longestWinStreak, stats.wonBy], [null, 0, {}]);
});

test('a long history keeps the last rating of each day', () => {
  const games = played('W'.repeat(400), DAY / 4);
  const { points } = ratingStats(games, null);
  assert.ok(points.length > 99 && points.length < 103, String(points.length));
  assert.equal(points.at(-1)!.rating, games.at(-1)!.rating);
  assert.equal(new Set(points.map((point) => point.at.slice(0, 10))).size, points.length);
});

test('anyone can read the statistics of a pool that was played', async () => {
  const h = await startHarness();
  try {
    const me = await h.makeUser('stats_me'), rana = await h.makeUser('stats_rana');
    h.repos.ratings.seedRatedGames(me.userId, 'standard', 'blitz', played('LW', DAY, { opponentId: rana.userId }));
    const { status, body } = await h.json('GET', '/v1/users/stats_me/ratings/standard/blitz');
    assert.equal(status, 200);
    assert.deepEqual([body.games, body.bestWin.handle, body.current], [2, 'stats_rana', { outcome: 'win', games: 1 }]);
    assert.equal((await h.json('GET', '/v1/users/stats_me/ratings/standard/rapid')).status, 404);
    assert.equal((await h.json('GET', '/v1/users/nobody_here/ratings/standard/blitz')).status, 404);
    assert.equal((await h.json('GET', '/v1/users/stats_me/ratings/standard/slow')).status, 422);
  } finally {
    await h.close();
  }
});

test('one address can ask for only so many statistics', async () => {
  const h = await startHarness({ rateLimit: { ...DEFAULT_RATE_LIMIT, ratingStats: { perIp: { maxRequests: 1, windowMs: 60_000 } } } });
  try {
    const statuses = [];
    for (let i = 0; i < 2; i++) statuses.push((await h.json('GET', '/v1/users/nobody_here/ratings/standard/blitz')).status);
    assert.deepEqual(statuses, [404, 429]);
  } finally {
    await h.close();
  }
});
