import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { uuidv7 } from '../src/ids.js';
import { InMemoryMistakesRepository, type MistakesRepository } from '../src/mistakes.js';
import { migrate } from '../src/pg/migrate.js';
import { PgMistakesRepository } from '../src/pg/mistakes.js';
import { createPool } from '../src/pg/pool.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const skip = DATABASE_URL ? false : 'DATABASE_URL not set';
const migrationsDir = process.cwd().endsWith(`${join('packages', 'persistence')}`)
  ? join(process.cwd(), 'migrations')
  : join(process.cwd(), 'packages', 'persistence', 'migrations');

const NOW = new Date('2026-12-25T12:00:00.000Z');
const later = (minutes: number): Date => new Date(NOW.getTime() + minutes * 60_000);

async function contract(repo: MistakesRepository, userId: string, otherId: string): Promise<void> {
  const card = (fen: string, dueAt = NOW) => ({
    id: uuidv7(), userId, gameId: uuidv7(), outside: false, ply: 7, fen, played: 'a2a3', accepted: ['e2e4', 'd2d4'], line: ['e2e4', 'e7e5'],
    grade: 'blunder', dueAt,
  });
  assert.deepEqual(await repo.totals(userId, NOW), { due: 0, learning: 0, memorised: 0, nextAt: null });
  await repo.add([]);
  const first = card('one w KQ - 0 9'), second = card('two w - - 0 1', later(-5)), waiting = card('three w - - 0 1', later(30));
  await repo.add([first, second, waiting]);
  // The same position later in a game, or in another one, is the same card.
  await repo.add([card('one w KQ - 3 21'), { ...first, id: uuidv7(), userId: otherId }]);

  assert.deepEqual((await repo.due(userId, NOW, 10)).map((row) => row.id), [second.id, first.id]);
  assert.equal((await repo.due(userId, NOW, 1)).length, 1);
  assert.deepEqual(await repo.totals(userId, NOW), { due: 2, learning: 3, memorised: 0, nextAt: later(30) });
  assert.deepEqual(await repo.find(userId, first.id), { ...first, box: 0 });
  assert.equal(await repo.find(otherId, first.id), null);

  assert.equal(await repo.schedule(otherId, first.id, NOW, 1, later(60)), false);
  assert.equal(await repo.schedule(userId, first.id, NOW, 0, later(60)), true);
  assert.equal(await repo.schedule(userId, first.id, NOW, 0, later(90)), false, 'the same answer twice moves the card once');
  assert.equal(await repo.schedule(userId, second.id, later(-5), 5, null), true);
  assert.deepEqual(await repo.totals(userId, NOW), { due: 0, learning: 2, memorised: 1, nextAt: later(30) });

  assert.equal(await repo.remove(otherId, first.id), false);
  assert.equal(await repo.remove(userId, first.id), true);
  assert.equal(await repo.remove(userId, first.id), false);
  assert.equal(await repo.find(userId, first.id), null);
  assert.equal(await repo.schedule(userId, first.id, later(60), 2, later(60)), false);
  await repo.add([card('one w KQ - 5 40')]);
  assert.deepEqual(await repo.totals(userId, NOW), { due: 0, learning: 1, memorised: 1, nextAt: later(30) }, 'reviewing the game again does not bring it back');
  assert.equal((await repo.totals(otherId, NOW)).due, 1);
}

test('mistake cards in memory', () => contract(new InMemoryMistakesRepository(), 'player', 'other'));

test('mistake cards in Postgres', { skip }, async () => {
  const pool = createPool();
  const ids = [uuidv7(), uuidv7()] as const;
  try {
    await migrate(pool, migrationsDir);
    for (const id of ids) {
      await pool.query('INSERT INTO users (id, handle, email_hash, created_at) VALUES ($1, $2, $3, $4)',
        [id, `mistakes_${id.slice(-12)}`, createHash('sha256').update(id).digest(), NOW]);
    }
    await contract(new PgMistakesRepository(pool), ...ids);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
    assert.equal((await pool.query('SELECT 1 FROM mistake_cards WHERE user_id = ANY($1::uuid[])', [ids])).rowCount, 0);
  } finally {
    await pool.end();
  }
});
