import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { migrate } from '../src/pg/migrate';
import { uuidv7 } from '../src/ids';
import { DuplicateUserError } from '../src/errors';
import { DELETED_WITH_ACCOUNT, KEPT_AFTER_DELETION } from '../src/pg/delete-account';
import { PgUsersRepository } from '../src/pg/repositories';
import { withTestDatabase } from '../src/test-support/database';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';

const count = async (pool: Pool, sql: string, id: string): Promise<number> => (await pool.query(sql, [id])).rowCount ?? 0;

test('every table that points at a player says what deleting an account does to it', { skip }, async () => {
  await withTestDatabase(async ({ pool }) => {
    await migrate(pool, join(process.cwd(), 'migrations'));
    const { rows } = await pool.query<{ reference: string }>(
      `SELECT DISTINCT c.conrelid::regclass || '.' || a.attname AS reference
         FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass`);
    assert.deepEqual(rows.map((row) => row.reference).sort(), [...DELETED_WITH_ACCOUNT, ...KEPT_AFTER_DELETION].sort());
  });
});

test('deleting an account empties it, keeps its games and never gives its name out again', { skip }, async () => {
  await withTestDatabase(async ({ pool }) => {
    await migrate(pool, join(process.cwd(), 'migrations'));
    const users = new PgUsersRepository(pool);
    const [mina, omar] = [uuidv7(), uuidv7()];
    await users.createWithPasswordAndRole({ id: mina, handle: 'Mina', email: 'mina@example.test', country: 'EG' }, 'hash', 'user');
    await users.createWithPasswordAndRole({ id: omar, handle: 'Omar' }, 'hash', 'user');
    const gameId = uuidv7();
    await pool.query(
      `INSERT INTO games (id, variant, rated, speed, white_id, black_id, result, started_at)
       VALUES ($1, 'standard', true, 'blitz', $2, $3, '1-0', now())`, [gameId, mina, omar]);
    await pool.query('INSERT INTO ratings (user_id, variant, speed, rating, rd, vol) VALUES ($1, $2, $3, 1500, 100, 0.06)', [mina, 'standard', 'blitz']);
    await pool.query('INSERT INTO social_follows (follower_id, followee_id, followed_at) VALUES ($1, $2, now()), ($2, $1, now())', [mina, omar]);
    await users.saveCollection(mina, 'stars', 0, []);
    await pool.query(`INSERT INTO search_documents (id, text, fields) VALUES
      ('player:' || $1::text, 'Mina', '{"type":"player"}'),
      ('game:' || $2::text, 'Mina Omar standard blitz', '{"type":"game","white":"mina","black":"omar","winner":"mina"}')`, [mina, gameId]);

    // Someone else in the team: it needs another owner first, and nothing is touched.
    const team = uuidv7();
    await pool.query(`INSERT INTO community_teams (id, slug, name, description, visibility, created_by, created_at)
      VALUES ($1, 'rooks', 'Rooks', '', 'public', $2, now())`, [team, mina]);
    await pool.query(`INSERT INTO community_memberships (team_id, player_id, role, joined_at)
      VALUES ($1, $2, 'owner', now()), ($1, $3, 'member', now())`, [team, mina, omar]);
    assert.equal(await users.deleteAccount(mina), 'owns_team');
    assert.equal((await users.findByHandle('Mina'))?.email, 'mina@example.test');

    await pool.query('DELETE FROM community_memberships WHERE player_id = $1', [omar]);
    assert.equal(await users.deleteAccount(mina), 'deleted');
    assert.equal(await users.deleteAccount(mina), 'missing');
    for (const reference of DELETED_WITH_ACCOUNT) {
      const [table, column] = reference.split('.');
      assert.equal(await count(pool, `SELECT 1 FROM ${table} WHERE ${column} = $1`, mina), 0, reference);
    }
    assert.equal(await count(pool, 'SELECT 1 FROM community_teams WHERE id = $1', team), 0, 'a team of one goes with its owner');
    const row = (await users.findById(mina))!;
    assert.match(row.handle, /^deleted-[0-9a-f]{8}$/);
    assert.deepEqual([row.email, row.emailHash, row.country], [null, null, null]);
    assert.equal(await users.findByHandle(row.handle), null);
    assert.equal(await count(pool, 'SELECT 1 FROM games WHERE white_id = $1', mina), 1);

    const documents = (await pool.query('SELECT id, text, fields FROM search_documents ORDER BY id')).rows;
    assert.deepEqual(documents, [{ id: `game:${gameId}`, text: `${row.handle} Omar standard blitz`,
      fields: { type: 'game', white: row.handle, black: 'omar', winner: row.handle } }]);

    for (const handle of ['Mina', 'mINA']) await assert.rejects(users.createGuest({ id: uuidv7(), handle }), DuplicateUserError);
    await users.createWithPasswordAndRole({ id: uuidv7(), handle: 'Mina2', email: 'mina@example.test' }, 'hash', 'user');
  });
});
