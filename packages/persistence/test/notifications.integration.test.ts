import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import type { Pool } from 'pg';
import { Game, type GameEvent } from '@chess-platform/game';
import { uuidv7 } from '../src/ids.js';
import { InMemoryNotificationsRepository, MAX_PUSH_SUBSCRIPTIONS, type NotificationsRepository } from '../src/notifications.js';
import { PostgresEventStore } from '../src/pg/event-store.js';
import { migrate } from '../src/pg/migrate.js';
import { PgNotificationsRepository } from '../src/pg/notifications.js';
import { PgUsersRepository } from '../src/pg/repositories.js';
import { withTestDatabase } from '../src/test-support/database.js';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';
const MIGRATIONS = join(process.cwd(), 'migrations');
const HOUR = 3_600_000;
const NOW = new Date('2026-12-26T12:00:00.000Z');
const later = (minutes: number): Date => new Date(NOW.getTime() + minutes * 60_000);

async function contract(repo: NotificationsRepository, me: string, other: string): Promise<void> {
  const seek = uuidv7(), conversation = uuidv7();
  const kinds = async (userId = me, now = later(6)): Promise<string[]> => (await repo.list(userId, now, 10)).map((row) => row.kind);
  await repo.put({ userId: me, kind: 'follow', subject: other, actorId: other, at: NOW });
  await repo.put({ userId: me, kind: 'message', subject: conversation, actorId: other, at: later(1) });
  await repo.put({ userId: me, kind: 'challenge', subject: seek, actorId: other, at: later(2), expiresAt: later(12) });
  await repo.put({ userId: other, kind: 'follow', subject: me, actorId: me, at: NOW });
  assert.deepEqual(await kinds(), ['challenge', 'message', 'follow']);
  assert.deepEqual(await kinds(me, later(12)), ['message', 'follow'], 'an expired challenge is not worth showing');
  assert.equal((await repo.list(me, later(6), 1)).length, 1);

  assert.deepEqual((await repo.takeUnpushed(later(1), later(3), 10)).map((row) => row.kind).sort(), ['challenge', 'message']);
  assert.deepEqual(await repo.takeUnpushed(later(1), later(3), 10), [], 'nothing is handed out twice');

  await repo.markRead(me, later(3), conversation);
  assert.deepEqual((await repo.list(me, later(6), 10)).map((row) => row.readAt?.getTime() ?? null), [null, later(3).getTime(), null]);
  await repo.markRead(me, later(4));
  assert.ok((await repo.list(me, later(6), 10)).every((row) => row.readAt));
  assert.equal((await repo.list(other, later(6), 10))[0]!.readAt, null);

  // Another message in the same conversation is the same entry, unread again. Following twice is no news.
  await repo.put({ userId: me, kind: 'message', subject: conversation, actorId: other, at: later(5) });
  await repo.put({ userId: me, kind: 'follow', subject: other, actorId: other, at: later(5) });
  const again = await repo.list(me, later(6), 10);
  assert.deepEqual(again.map((row) => [row.kind, row.readAt === null]), [['message', true], ['challenge', false], ['follow', false]]);
  assert.deepEqual((await repo.takeUnpushed(later(1), later(6), 10)).map((row) => row.subject), [conversation]);

  await repo.remove(me, 'challenge', seek);
  assert.deepEqual(await kinds(), ['message', 'follow']);
  await repo.prune(later(1));
  assert.deepEqual(await kinds(), ['message']);

  const browser = (n: number, userId = me) => ({ endpoint: `https://fcm.googleapis.com/${n}`, userId, p256dh: 'key', auth: 'secret', locale: 'ar' });
  for (let n = 0; n <= MAX_PUSH_SUBSCRIPTIONS; n++) await repo.subscribe(browser(n), later(n));
  const mine = await repo.subscriptions([me]);
  assert.equal(mine.length, MAX_PUSH_SUBSCRIPTIONS);
  assert.ok(!mine.some((row) => row.endpoint === browser(0).endpoint), 'the oldest browser is dropped');
  await repo.subscribe(browser(1, other), later(20));
  assert.deepEqual(await repo.subscriptions([other]), [browser(1, other)], 'a browser belongs to whoever signed in there last');
  assert.equal((await repo.subscriptions([me])).length, MAX_PUSH_SUBSCRIPTIONS - 1);
  await repo.unsubscribe(browser(1).endpoint);
  assert.deepEqual(await repo.subscriptions([other]), []);
}

async function users(pool: Pool, count = 2): Promise<string[]> {
  const repo = new PgUsersRepository(pool);
  const ids = Array.from({ length: count }, () => uuidv7());
  for (const id of ids) await repo.create({ id, handle: `nt_${id.slice(-12)}` });
  return ids;
}

test('notifications in memory', () => contract(new InMemoryNotificationsRepository(), uuidv7(), uuidv7()));

test('notifications in Postgres', { skip }, () => withTestDatabase(async ({ pool }) => {
  await migrate(pool, MIGRATIONS);
  const [me, other] = await users(pool) as [string, string];
  await contract(new PgNotificationsRepository(pool), me, other);
  await pool.query('DELETE FROM users WHERE id = $1', [me]);
  assert.equal((await pool.query('SELECT 1 FROM notifications')).rowCount, 0, 'what an account did leaves with it');
}));

test('a daily game tells each player when it is their turn', { skip }, () => withTestDatabase(async ({ pool }) => {
  await migrate(pool, MIGRATIONS);
  const store = new PostgresEventStore(pool);
  const repo = new PgNotificationsRepository(pool);
  const at = Date.now();
  const start = async (white: string, black: string, kind: 'daily' | 'sudden_death' = 'daily'): Promise<string> => {
    const gameId = uuidv7();
    await store.append(gameId, -1, Game.create({
      gameId, players: { white, black }, rated: false, at, timeControl: { kind, initialMs: 24 * HOUR, incrementMs: 0, delayMs: 0 },
    }).events);
    return gameId;
  };
  const step = async (gameId: string, change: (game: Game) => { events: GameEvent[] }): Promise<void> => {
    const stored = await store.load(gameId);
    await store.append(gameId, stored.at(-1)!.seq, change(Game.fromEvents(stored.map((row) => row.event))).events);
  };
  const said = async (userId: string): Promise<(string | null)[][]> =>
    (await repo.list(userId, new Date(), 10)).map(({ kind, detail, actorId }) => [kind, detail, actorId]);

  const [white, black] = await users(pool) as [string, string];
  const game = await start(white, black);
  assert.deepEqual([await said(white), await said(black)], [[['turn', null, black]], [['started', null, white]]]);
  await step(game, (g) => g.playMove('f2f3', at + 1));
  assert.deepEqual([await said(white), await said(black)], [[], [['turn', 'f3', white]]]);

  await repo.hurry(new Date(), new Date(Date.now() + 3 * HOUR));
  assert.equal((await said(black)).length, 1, 'a day is left');
  for (let i = 0; i < 2; i++) await repo.hurry(new Date(), new Date(Date.now() + 25 * HOUR));
  assert.deepEqual((await said(black)).map((row) => row[0]).sort(), ['hurry', 'turn']);
  const hurried = async (): Promise<boolean> => (await pool.query(`SELECT read_at IS NULL AS fresh FROM notifications WHERE kind = 'hurry'`)).rows[0].fresh;
  await repo.markRead(black, new Date());
  await pool.query('UPDATE flag_deadlines SET due_ms = due_ms + 5000 WHERE game_id = $1', [game]);
  await repo.hurry(new Date(), new Date(Date.now() + 25 * HOUR));
  assert.equal(await hurried(), false, 'five seconds are no news');
  await pool.query('UPDATE flag_deadlines SET due_ms = due_ms + $2::bigint WHERE game_id = $1', [game, 24 * HOUR]);
  await repo.hurry(new Date(), new Date(Date.now() + 49 * HOUR));
  assert.equal(await hurried(), true, 'a vacation moved the deadline, so the new one is announced too');
  await step(game, (g) => g.playMove('e7e5', at + 2));
  assert.deepEqual(await said(black), [], 'a move answers both');

  await step(game, (g) => g.playMove('g2g4', at + 3));
  await step(game, (g) => g.playMove('d8h4', at + 4));
  assert.deepEqual([await said(white), await said(black)], [[['ended', 'lost', black]], []], 'who gave mate knows');

  const resigned = await start(white, black);
  await step(resigned, (g) => g.playMove('e2e4', at + 1));
  await step(resigned, (g) => g.resign('b', at + 2));
  assert.deepEqual((await said(white))[0], ['ended', 'won', black]);
  assert.deepEqual(await said(black), []);

  await start(white, black, 'sudden_death');
  assert.equal((await said(white)).length, 2, 'only daily games');

  // Neither an engine nor a player who is no account stops the game.
  await pool.query(`UPDATE users SET flags = '{"bot": true}'::jsonb WHERE id = $1`, [black]);
  await start(white, black);
  await start(uuidv7(), white);
  assert.deepEqual([(await said(white)).map((row) => row[0]).sort(), await said(black)], [['ended', 'ended', 'started', 'turn'], []]);
  await pool.query('ALTER TABLE notifications ADD COLUMN broken integer NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE notifications ALTER COLUMN broken DROP DEFAULT');
  await start(white, black);
}));
