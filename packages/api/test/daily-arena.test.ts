import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTournamentsRepository } from '../src/fakes';
import { ArenaService } from '../src/tournament/arena.service';
import { DAILY_ARENA_NAME, DailyArena, dailyArenaId } from '../src/tournament/daily-arena';
import { InMemoryGameLauncher } from '../src/tournament/launcher';

const NOON = Date.UTC(2026, 11, 26, 12);
const DAY = 86_400_000;

test('one arena is open a day, whoever asks and however often, until midnight UTC', async () => {
  let now = NOON;
  const repo = new InMemoryTournamentsRepository();
  const arenas = new ArenaService(repo, new InMemoryGameLauncher({ next: () => 'game' }), () => now);
  const daily = new DailyArena(arenas, undefined, () => now);
  const other = new DailyArena(arenas, undefined, () => now);

  const id = await daily.ensure();
  assert.equal(id, dailyArenaId('2026-12-26'));
  assert.equal(await daily.ensure(), id);
  assert.equal(await other.ensure(), id);
  assert.equal((await repo.list(10)).length, 1);

  const arena = await arenas.load(id);
  assert.equal(arena.getState(), 'running');
  assert.equal(arena.config.name, 'Daily Arena 2026-12-26');
  assert.equal(arena.isExpired(NOON + DAY / 2 - 1), false);
  assert.equal(arena.isExpired(NOON + DAY / 2), true);
  assert.deepEqual((await arenas.register(id, 'latecomer')).toSnapshot().participants, ['latecomer']);

  now += DAY / 2;
  assert.notEqual(await daily.ensure(), id);
  assert.equal((await repo.list(10)).length, 2);
});

test('replicas that see the day change together all find the one arena, and none reports a failure', async () => {
  const repo = new InMemoryTournamentsRepository();
  const warned: string[] = [];
  const logger = { debug() {}, info() {}, error() {}, warn: (message: string) => { warned.push(message); } } as never;
  const replicas = [1, 2, 3].map(() => new DailyArena(
    new ArenaService(repo, new InMemoryGameLauncher({ next: () => 'game' }), () => NOON, logger), logger, () => NOON));
  const ids = await Promise.all(replicas.map((replica) => replica.ensure()));
  assert.deepEqual([...new Set(ids)], [dailyArenaId('2026-12-26')]);
  assert.equal((await repo.list(10)).length, 1);
  assert.deepEqual(warned, []);
});

test('a failure to open that is not another replica is reported', async () => {
  const repo = new InMemoryTournamentsRepository();
  repo.save = async () => { throw new Error('no database'); };
  const arenas = new ArenaService(repo, new InMemoryGameLauncher({ next: () => 'game' }), () => NOON);
  await assert.rejects(new DailyArena(arenas, undefined, () => NOON).ensure(), /no database/);
});

test('an arena whose start slipped past midnight is over at once and pairs nobody', async () => {
  const midnight = NOON + DAY / 2;
  const arenas = new ArenaService(new InMemoryTournamentsRepository(), new InMemoryGameLauncher({ next: () => 'game' }), () => midnight + 5);
  await arenas.create({ id: 'late', name: 'late', variant: 'standard',
    timeControl: { kind: 'increment', initialMs: 180_000, incrementMs: 2_000, delayMs: 0 }, durationMs: DAY / 2 });
  for (const player of ['p1', 'p2']) await arenas.register('late', player);
  const arena = await arenas.startUntil('late', midnight);
  assert.deepEqual(arena.toSnapshot().activeGames, {});
  assert.equal(arena.isExpired(midnight + 6), true);
});

test('only the site gives a daily arena its name', () => {
  assert.equal(DAILY_ARENA_NAME.test('Daily Arena 2026-12-26'), true);
  assert.equal(DAILY_ARENA_NAME.test(' daily  arena 2026-12-26 '), true);
  assert.equal(DAILY_ARENA_NAME.test('Daily Arena of Cairo'), false);
});

test('an arena left unstarted by a process that stopped is started by the next, and still ends at midnight', async () => {
  const later = NOON + 5 * 3_600_000;
  const repo = new InMemoryTournamentsRepository();
  const arenas = new ArenaService(repo, new InMemoryGameLauncher({ next: () => 'game' }), () => later);
  const id = dailyArenaId('2026-12-26');
  await arenas.create({ id, name: 'Daily Arena 2026-12-26', variant: 'standard',
    timeControl: { kind: 'increment', initialMs: 180_000, incrementMs: 2_000, delayMs: 0 }, durationMs: DAY / 2 });
  await new DailyArena(arenas, undefined, () => later).ensure();
  const arena = await arenas.load(id);
  assert.equal(arena.getState(), 'running');
  assert.equal(arena.isExpired(NOON + DAY / 2 - 1), false);
  assert.equal(arena.isExpired(NOON + DAY / 2), true);
});
