import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTournamentsRepository } from '../src/fakes';
import { ArenaService } from '../src/tournament/arena.service';
import { DailyArena, dailyArenaId } from '../src/tournament/daily-arena';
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

test('an arena left unstarted by a process that stopped is started by the next', async () => {
  const repo = new InMemoryTournamentsRepository();
  const arenas = new ArenaService(repo, new InMemoryGameLauncher({ next: () => 'game' }), () => NOON);
  const id = dailyArenaId('2026-12-26');
  await arenas.create({ id, name: 'Daily Arena 2026-12-26', variant: 'standard',
    timeControl: { kind: 'increment', initialMs: 180_000, incrementMs: 2_000, delayMs: 0 }, durationMs: DAY / 2 });
  await new DailyArena(arenas, undefined, () => NOON).ensure();
  assert.equal((await arenas.load(id)).getState(), 'running');
});
