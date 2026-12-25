import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { uuidv7 } from '../src/ids.js';
import { migrate } from '../src/pg/migrate.js';
import { createPool } from '../src/pg/pool.js';
import { PgPuzzleRatingsRepository } from '../src/pg/puzzle-ratings.js';
import { InMemoryPuzzleRatingsRepository, type PuzzleRatingsRepository } from '../src/puzzle-ratings.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const skip = DATABASE_URL ? false : 'DATABASE_URL not set';
const migrationsDir = process.cwd().endsWith(`${join('packages', 'persistence')}`)
  ? join(process.cwd(), 'migrations')
  : join(process.cwd(), 'packages', 'persistence', 'migrations');

const FRESH = { rating: 1200, rd: 350, vol: 0.06 };
const at = (minutes: number): Date => new Date(Date.UTC(2026, 11, 26, 12, minutes));

async function contract(repo: PuzzleRatingsRepository, userId: string, otherId: string): Promise<void> {
  assert.equal(await repo.find(userId), null);
  assert.equal(await repo.assign(userId, null, 'aaaaa', 'normal', FRESH), true);
  assert.equal(await repo.assign(userId, null, 'zzzzz', 'normal', FRESH), false, 'another page was first');
  assert.equal(await repo.assign(userId, 'zzzzz', 'bbbbb', 'normal', FRESH), false);
  const first = (await repo.find(userId))!;
  assert.deepEqual(first, { ...FRESH, played: 0, solved: 0, streak: 0, bestStreak: 0, current: 'aaaaa', difficulty: 'normal' });

  const solved = { rating: 1362.5, rd: 290.25, vol: 0.06, played: 1, solved: 1, streak: 1, bestStreak: 1, current: null, difficulty: 'normal' };
  const attempt = { puzzleId: 'aaaaa', solved: true, rating: 1363, change: 163, at: at(1) };
  assert.equal(await repo.record(userId, first, solved, { ...attempt, puzzleId: 'bbbbb' }), false, 'a puzzle the player does not hold');
  assert.equal(await repo.record(otherId, first, solved, attempt), false);
  assert.equal(await repo.record(userId, first, solved, attempt), true);
  assert.equal(await repo.record(userId, first, solved, attempt), false, 'the same answer twice counts once');
  assert.deepEqual(await repo.find(userId), solved);

  assert.equal(await repo.assign(userId, null, 'ddddd', 'normal', FRESH), true);
  assert.equal(await repo.assign(userId, 'ddddd', 'bbbbb', 'harder', FRESH), true, 'traded for another');
  const second = (await repo.find(userId))!;
  assert.deepEqual(second, { ...solved, current: 'bbbbb', difficulty: 'harder' }, 'only a new player starts from the beginning');
  const missed = { ...solved, difficulty: 'harder', rating: 1300, played: 2, streak: 0 };
  assert.equal(await repo.record(userId, second, missed, { puzzleId: 'bbbbb', solved: false, rating: 1300, change: -63, at: at(2) }), true);
  assert.deepEqual((await repo.recent(userId, 10)).map((row) => [row.puzzleId, row.solved, row.rating, row.change]),
    [['bbbbb', false, 1300, -63], ['aaaaa', true, 1363, 163]]);
  assert.equal((await repo.recent(userId, 1)).length, 1);
  assert.deepEqual([...await repo.answered(userId)].sort(), ['aaaaa', 'bbbbb']);
  assert.deepEqual([...await repo.answered(otherId)], []);

  await repo.assign(userId, null, 'aaaaa', 'harder', FRESH);
  const third = (await repo.find(userId))!;
  assert.equal(await repo.record(userId, third, { ...missed, played: 3 }, { ...attempt, solved: false, rating: 1290, change: -10, at: at(3) }), true);
  assert.deepEqual((await repo.recent(userId, 10)).map((row) => row.puzzleId), ['aaaaa', 'bbbbb'], 'a puzzle met again keeps its latest answer');
}

test('puzzle ratings in memory', () => contract(new InMemoryPuzzleRatingsRepository(), 'player', 'other'));

test('puzzle ratings in Postgres', { skip }, async () => {
  const pool = createPool();
  const ids = [uuidv7(), uuidv7()] as const;
  try {
    await migrate(pool, migrationsDir);
    for (const id of ids) {
      await pool.query('INSERT INTO users (id, handle, email_hash, created_at) VALUES ($1, $2, $3, $4)',
        [id, `puzzles_${id.slice(-12)}`, createHash('sha256').update(id).digest(), at(0)]);
    }
    await contract(new PgPuzzleRatingsRepository(pool), ...ids);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
    assert.equal((await pool.query('SELECT 1 FROM puzzle_players WHERE user_id = ANY($1::uuid[])', [ids])).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM puzzle_attempts WHERE user_id = ANY($1::uuid[])', [ids])).rowCount, 0);
  } finally {
    await pool.end();
  }
});
