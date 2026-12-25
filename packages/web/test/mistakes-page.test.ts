import test from 'node:test';
import assert from 'node:assert/strict';
import { inTime } from '../src/app/mistakes-page.js';

test('says when a mistake comes back in the largest unit that fits', () => {
  const now = Date.UTC(2026, 11, 26), at = (ms: number) => new Date(now + ms).toISOString();
  const DAY = 86_400_000;
  assert.equal(inTime(at(600_000), 'en', now), 'in 10 minutes');
  assert.equal(inTime(at(DAY - 1_500), 'en', now), 'in 1 day', 'the seconds the answer took do not make it 24 hours');
  assert.equal(inTime(at(21 * DAY), 'en', now), 'in 21 days');
  assert.equal(inTime(at(5 * 3_600_000), 'en', now), 'in 5 hours');
  assert.equal(inTime(at(-5), 'en', now), 'in 1 minute');
  assert.match(inTime(at(3 * DAY), 'ar', now), /3/, 'Latin digits in Arabic');
});
