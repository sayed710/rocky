import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Game } from '@chess-platform/game';
import type { Pool } from 'pg';
import { migrate } from '../src/pg/migrate';
import { uuidv7 } from '../src/ids';
import { DuplicateUserError } from '../src/errors';
import { DELETED_WITH_ACCOUNT, KEPT_AFTER_DELETION } from '../src/pg/delete-account';
import { PostgresEventStore } from '../src/pg/event-store';
import { PgSeekAcceptor, PgSeeksRepository, PgUsersRepository } from '../src/pg/repositories';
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
    // Replies prepared for a daily game name their player without a foreign key.
    const listed = [...DELETED_WITH_ACCOUNT, ...KEPT_AFTER_DELETION].filter((reference) => reference !== 'daily_replies.owner_id');
    assert.deepEqual(rows.map((row) => row.reference).sort(), listed.sort());

    // Nothing new is written for a deleted account, except by the server itself.
    const guarded = await pool.query<{ name: string; args: string }>(
      "SELECT tgrelid::regclass::text AS name, encode(tgargs, 'escape') AS args FROM pg_trigger WHERE tgname = 'refuse_deleted_account'");
    const byServer = ['games', 'ratings', 'notifications', 'achievement_progress', 'daily_vacation_balance'];
    assert.deepEqual(
      guarded.rows.flatMap(({ name, args }) => args.split('\\000').filter(Boolean).map((column) => `${name}.${column}`)).sort(),
      rows.map((row) => row.reference).filter((reference) => !byServer.includes(reference.split('.')[0]!)).sort());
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
    await pool.query("INSERT INTO search_embeddings (id, embedding) SELECT id, array_fill(0.1, ARRAY[256])::vector FROM search_documents");
    await pool.query("INSERT INTO daily_replies (game_id, owner_id, ply, expected, reply) VALUES ($1, $2, 1, 'e2e4', 'e7e5')", [gameId, mina]);

    // A tournament that is not over holds a place for the player, until they withdraw from it.
    const tournament = (withdrawn: readonly string[]): Promise<unknown> => pool.query(
      `INSERT INTO tournaments (id, name, format, state, participant_count, snapshot) VALUES ('open', 'Open', 'swiss', 'running', 2, $1)
       ON CONFLICT (id) DO UPDATE SET snapshot = EXCLUDED.snapshot`, [JSON.stringify({ participants: [mina, omar], withdrawn })]);
    await tournament([]);
    assert.equal(await users.deleteAccount(mina), 'in_tournament');
    await tournament([mina]);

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
    assert.match(row.handle, /^deleted-[0-9a-f]{16}$/);
    assert.deepEqual([row.email, row.emailHash, row.country], [null, null, null]);
    assert.equal(await users.findByHandle(row.handle), null);
    assert.equal(await count(pool, 'SELECT 1 FROM games WHERE white_id = $1', mina), 1);
    assert.equal((await pool.query('SELECT 1 FROM search_embeddings')).rowCount, 0, 'no vector is left of the old name');

    // A token, a password reset or a follower that comes late finds nobody. What the server writes itself still works.
    const nobody = { code: '23503' };
    await assert.rejects(users.setPassword(mina, 'new hash'), nobody);
    await assert.rejects(users.saveCollection(mina, 'stars', 0, []), nobody);
    await assert.rejects(pool.query('INSERT INTO social_follows (follower_id, followee_id, followed_at) VALUES ($1, $2, now())', [omar, mina]), nobody);
    await pool.query('INSERT INTO ratings (user_id, variant, speed, rating, rd, vol) VALUES ($1, $2, $3, 1500, 100, 0.06)', [mina, 'standard', 'blitz']);

    const documents = (await pool.query('SELECT id, text, fields FROM search_documents ORDER BY id')).rows;
    assert.deepEqual(documents, [{ id: `game:${gameId}`, text: `${row.handle} Omar standard blitz`,
      fields: { type: 'game', white: row.handle, black: 'omar', winner: row.handle } }]);

    for (const handle of ['Mina', 'mINA']) await assert.rejects(users.createGuest({ id: uuidv7(), handle }), DuplicateUserError);
    await users.createWithPasswordAndRole({ id: uuidv7(), handle: 'Mina2', email: 'mina@example.test' }, 'hash', 'user');
  });
});

test('a player in a running game stays, and a game cannot start with one who has gone', { skip }, async () => {
  await withTestDatabase(async ({ pool }) => {
    await migrate(pool, join(process.cwd(), 'migrations'));
    const users = new PgUsersRepository(pool);
    const [mina, omar] = [uuidv7(), uuidv7()];
    await users.createWithPasswordAndRole({ id: mina, handle: 'Mina' }, 'hash', 'user');
    await users.createWithPasswordAndRole({ id: omar, handle: 'Omar' }, 'hash', 'user');
    const timeControl = { kind: 'sudden_death', initialMs: 300_000, incrementMs: 0, delayMs: 0 } as const;
    const created = (gameId: string) => Game.create({ gameId, variant: 'standard', timeControl, players: { white: mina, black: omar }, rated: false, at: 1_000 });

    const gameId = uuidv7();
    const events = new PostgresEventStore(pool);
    const start = created(gameId);
    const head = await events.append(gameId, -1, start.events);
    assert.equal(await users.deleteAccount(mina), 'active_human_game');
    await events.append(gameId, head, start.game.resign('w', 2_000).events);
    assert.equal(await users.deleteAccount(mina), 'deleted');

    // Omar offered a game, and Mina's other tab takes it now.
    const seek = await new PgSeeksRepository(pool).create({ id: uuidv7(), creatorId: omar, variant: 'standard', timeControl, rated: false });
    const late = uuidv7();
    const taken = await new PgSeekAcceptor(pool).accept(seek.id, late, created(late).events, {
      id: late, variant: 'standard', rated: false, speed: 'blitz', whiteId: mina, blackId: omar, startedAt: new Date(1_000),
    });
    assert.equal(taken, null);
    assert.equal(await count(pool, 'SELECT 1 FROM game_events WHERE game_id = $1', late), 0);
    assert.equal(await count(pool, 'SELECT 1 FROM seeks WHERE id = $1 AND game_id IS NULL', seek.id), 1, 'the offer is still open');
  });
});
