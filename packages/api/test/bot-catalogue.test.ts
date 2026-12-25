import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BOT_ACCOUNTS, botAccountByLevel, botAccountByUserId } from '../src/bot/catalogue';

test('every account of the bot catalogue is seeded by a migration under the same id and name', () => {
  const directory = [
    join(__dirname, '..', '..', '..', 'persistence', 'migrations'),
    join(process.cwd(), 'packages', 'persistence', 'migrations'),
    join(process.cwd(), '..', 'persistence', 'migrations'),
  ].find((p) => existsSync(p));
  assert.ok(directory, 'the migrations must be found');

  const sql = ['0021_engine_bots.sql', '0072_engine_bot_levels.sql']
    .map((name) => readFileSync(join(directory, name), 'utf8')).join('\n');

  assert.equal(BOT_ACCOUNTS.length, 3 + 8 + 8, 'the three older opponents, Stockfish 1 to 8 and Leela 1 to 8');
  assert.equal(new Set(BOT_ACCOUNTS.map((bot) => bot.userId)).size, BOT_ACCOUNTS.length);

  for (const bot of BOT_ACCOUNTS) {
    assert.match(sql, new RegExp(`'${bot.userId}',\\s+'${bot.handle}'`), bot.level);
  }
});

test('botAccountByLevel resolves valid levels and returns undefined for unknown levels', () => {
  assert.equal(botAccountByLevel('novice')?.handle, 'gambit-novice');
  assert.equal(botAccountByLevel('club')?.handle, 'gambit-club');
  assert.equal(botAccountByLevel('master')?.handle, 'gambit-master');
  assert.equal(botAccountByLevel('stockfish-8')?.handle, 'gambit-stockfish-8');
  assert.equal(botAccountByLevel('leela-1')?.leela, true);
  assert.equal(botAccountByLevel('stockfish-9'), undefined);
  assert.equal(botAccountByLevel('unknown'), undefined);
});

test('botAccountByUserId resolves valid user ids and returns undefined for unknown ids', () => {
  assert.equal(botAccountByUserId('00000000-0000-7000-8000-000000000001')?.level, 'novice');
  assert.equal(botAccountByUserId('00000000-0000-7000-8000-000000000002')?.level, 'club');
  assert.equal(botAccountByUserId('00000000-0000-7000-8000-000000000003')?.level, 'master');
  assert.equal(botAccountByUserId('00000000-0000-0000-0000-000000000000'), undefined);
});
