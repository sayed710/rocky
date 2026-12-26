import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ratingTicks } from '../src/app/rating-graph.js';
import { pointsWithin, usefulRanges } from '../src/app/rating-stats.js';

test('the scale covers the ratings with a few round numbers', () => {
  assert.deepEqual(ratingTicks(1500, 1500), [1490, 1500, 1510]);
  assert.deepEqual(ratingTicks(1502, 1548), [1500, 1520, 1540, 1560]);
  assert.deepEqual(ratingTicks(1180, 1730), [1000, 1200, 1400, 1600, 1800]);
  for (const [low, high] of [[1500, 1501], [400, 2900], [1499.6, 1500.2], [-120, 90], [0, 9000]] as const) {
    const ticks = ratingTicks(low, high);
    assert.ok(ticks[0]! < low && ticks.at(-1)! > high && ticks.length <= 7, `${low} to ${high}: ${ticks.join()}`);
  }
});

test('a period starts from the rating the player had when it began', () => {
  const now = Date.parse('2026-12-26T00:00:00.000Z');
  const point = (daysAgo: number, rating: number) => ({ at: new Date(now - daysAgo * 86_400_000).toISOString(), rating });
  const points = [point(200, 1500), point(40, 1600), point(10, 1650)];
  assert.equal(pointsWithin(points, 0, now), points);
  assert.equal(pointsWithin(points, 365, now), points);
  assert.deepEqual(pointsWithin(points, 30, now), [point(30, 1600), point(10, 1650)]);
  assert.deepEqual(pointsWithin(points, 5, now), [point(5, 1650)]);
  assert.deepEqual(usefulRanges(points, now), [30, 90, 0]);
  assert.deepEqual(usefulRanges(points.slice(1), now), [30, 0], 'three months would show no more than everything does');
});
