import test from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers';
import { DEFAULT_RATE_LIMIT } from '../src/config';
import { BOT_ACCOUNTS } from '../src/bot/catalogue';
import { Game } from '@chess-platform/game';
import type { AnalysisProvider } from '@chess-platform/engine';
import { AnalysisService } from '../src/analysis/service';

const idle: AnalysisProvider = {
  analyze: async () => [], play: async () => { throw new Error('nothing plays here'); }, capabilitiesFor: () => undefined,
};

test('without Leela on the server her levels answer 503 and start no game', async () => {
  const h = await startHarness();
  try {
    const human = await h.makeUser('carol-player');
    const res = await h.json('POST', '/v1/games/bot', {
      token: human.token,
      body: { level: 'leela-3', variant: 'standard', timeControl: { kind: 'unlimited', initialMs: 0, incrementMs: 0, delayMs: 0 } },
    });
    assert.equal(res.status, 503);
    assert.equal(res.body.error.message, 'Leela is not configured');
  } finally {
    await h.close();
  }
});

test('Leela starts no game of a variant she does not play', async () => {
  const leela = new AnalysisService({ provider: idle, supportsVariant: (variant) => variant === 'standard' });
  const h = await startHarness({}, { leela });
  try {
    const human = await h.makeUser('dave-player');
    const res = await h.json('POST', '/v1/games/bot', {
      token: human.token,
      body: { level: 'leela-3', variant: 'atomic', timeControl: { kind: 'unlimited', initialMs: 0, incrementMs: 0, delayMs: 0 } },
    });
    assert.equal(res.status, 422);
  } finally {
    await h.close();
  }
});

test('POST /v1/games/bot creates games against each bot level', async () => {
  const h = await startHarness({}, { leela: new AnalysisService({ provider: idle }) });
  try {
    const human = await h.makeUser('alice-player');

    for (const bot of BOT_ACCOUNTS) {
      const res = await h.json('POST', '/v1/games/bot', {
        token: human.token,
        body: {
          level: bot.level,
          variant: 'standard',
          timeControl: { kind: 'increment', initialMs: 300000, incrementMs: 3000, delayMs: 0 },
          color: 'white',
        },
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.rated, false, 'bot games must be unrated');
      assert.equal(res.body.whiteId, human.userId);
      assert.equal(res.body.blackId, bot.userId);

      // Verify persistence in repos
      const storedGame = await h.repos.games.findById(res.body.id);
      assert.ok(storedGame, 'game row must be created');
      assert.equal(storedGame.whiteId, human.userId);
      assert.equal(storedGame.blackId, bot.userId);
      assert.equal(storedGame.rated, false);

      const events = await h.repos.events.load(res.body.id);
      assert.ok(events.length > 0, 'game events must be created');
      assert.equal(events[0]!.event.type, 'GameCreated');
    }
  } finally {
    await h.close();
  }
});

test('POST /v1/games/bot rejects unknown bot level with 400', async () => {
  const h = await startHarness();
  try {
    const human = await h.makeUser('bob-player');

    const res = await h.json('POST', '/v1/games/bot', {
      token: human.token,
      body: {
        level: 'grandmaster',
        variant: 'standard',
        timeControl: { kind: 'unlimited', initialMs: 0, incrementMs: 0, delayMs: 0 },
      },
    });

    assert.equal(res.status, 400);
    assert.ok(res.body.error.message.includes('novice, club, master'), 'error message names valid levels');
  } finally {
    await h.close();
  }
});

test('InMemoryGameStarter returns false on duplicate gameId and does not duplicate', async () => {
  const h = await startHarness();
  try {
    const gameId = '00000000-0000-7000-8000-000000000099';
    const { events } = Game.create({
      gameId,
      variant: 'standard',
      timeControl: { kind: 'unlimited', initialMs: 0, incrementMs: 0, delayMs: 0 },
      players: { white: 'player-1', black: 'player-2' },
      rated: false,
      at: Date.now(),
    });

    const gameStart = {
      id: gameId,
      variant: 'standard' as const,
      rated: false,
      speed: 'blitz' as const,
      whiteId: 'player-1',
      blackId: 'player-2',
      startedAt: new Date(),
    };

    const first = await h.repos.gameStarter.start(gameId, events, gameStart);
    assert.equal(first, true);

    const second = await h.repos.gameStarter.start(gameId, events, gameStart);
    assert.equal(second, false, 'duplicate gameId must return false');
  } finally {
    await h.close();
  }
});

test('registration refuses a reserved engine bot handle', async () => {
  // Migration 0021 seeds these handles, and `users.handle` is UNIQUE. A human holding one turns
  // that migration into a unique violation that aborts the deploy, so the handles are unclaimable.
  // More bots than one address may register in an hour.
  const h = await startHarness({ rateLimit: { ...DEFAULT_RATE_LIMIT, enabled: false } });
  try {
    for (const bot of BOT_ACCOUNTS) {
      const res = await h.json('POST', '/v1/auth/register', {
        body: { handle: bot.handle, password: 'correct horse battery', email: `${bot.handle}@example.test` },
      });
      assert.equal(res.status, 409, `${bot.handle} must be reserved`);
      assert.equal(res.body.error.code, 'conflict');
    }

    // Case-insensitively, because the column is CITEXT.
    const upper = await h.json('POST', '/v1/auth/register', {
      body: { handle: BOT_ACCOUNTS[0]!.handle.toUpperCase(), password: 'correct horse battery', email: `${BOT_ACCOUNTS[0]!.handle.toUpperCase()}@example.test` },
    });
    assert.equal(upper.status, 409, 'reservation is case-insensitive');

    // An ordinary handle still registers.
    const ok = await h.json('POST', '/v1/auth/register', {
      body: { handle: 'ordinary-human', password: 'correct horse battery', email: 'ordinary-human@example.test' },
    });
    assert.equal(ok.status, 201);
  } finally {
    await h.close();
  }
});

test('two engines can be set to play each other, on the sides asked for', async () => {
  const h = await startHarness({}, { leela: new AnalysisService({ provider: idle }) });
  try {
    const viewer = await h.makeUser('erin-watcher');
    const start = (body: object) => h.json('POST', '/v1/games/bot', {
      token: viewer.token,
      body: { variant: 'standard', timeControl: { kind: 'increment', initialMs: 300_000, incrementMs: 0, delayMs: 0 }, ...body },
    });
    const idOf = (level: string) => BOT_ACCOUNTS.find((bot) => bot.level === level)!.userId;

    const res = await start({ level: 'leela-2', against: 'stockfish-8', color: 'white' });
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.whiteId, res.body.blackId, res.body.rated], [idOf('stockfish-8'), idOf('leela-2'), false]);

    assert.equal((await start({ level: 'leela-2', against: 'leela-2' })).status, 422);
    assert.equal((await start({ level: 'leela-2', against: 'nobody' })).status, 400);

    // Refused requests cost nothing; games that the server then has to play do.
    for (let i = 1; i < DEFAULT_RATE_LIMIT.engineGame.perUser.maxRequests; i += 1) {
      assert.equal((await start({ level: 'stockfish-1', against: 'stockfish-2' })).status, 200);
    }
    assert.equal((await start({ level: 'stockfish-1', against: 'stockfish-2' })).status, 429);
    assert.equal((await start({ level: 'stockfish-1' })).status, 200, 'playing one yourself has no such limit');
  } finally {
    await h.close();
  }
});

test('without Leela on the server she cannot be the second engine either', async () => {
  const h = await startHarness();
  try {
    const viewer = await h.makeUser('frank-watcher');
    const res = await h.json('POST', '/v1/games/bot', {
      token: viewer.token,
      body: { level: 'stockfish-3', against: 'leela-3', variant: 'standard', timeControl: { kind: 'unlimited', initialMs: 0, incrementMs: 0, delayMs: 0 } },
    });
    assert.equal(res.status, 503);
  } finally {
    await h.close();
  }
});
