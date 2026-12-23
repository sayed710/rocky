import test from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers';

const TIME = { kind: 'increment', initialMs: 300000, incrementMs: 3000, delayMs: 0 };

test('GET /v1/games/:id names both players and their rating in the pool of the game', async () => {
  const h = await startHarness();
  try {
    const alice = await h.makeUser('alice-player');
    const bob = await h.makeUser('bob-player');
    const rating = { rd: 60, vol: 0.06 };
    await h.repos.ratings.upsert({ userId: alice.userId, variant: 'standard', speed: 'blitz', rating: 1612.4, ...rating });
    // Another pool must not leak into this game.
    await h.repos.ratings.upsert({ userId: bob.userId, variant: 'standard', speed: 'rapid', rating: 1900, ...rating });
    const seek = await h.json('POST', '/v1/seeks', { token: alice.token, body: { variant: 'standard', timeControl: TIME, color: 'white' } });
    const accepted = await h.json('POST', `/v1/seeks/${seek.body.id}/accept`, { token: bob.token });

    const res = await h.json('GET', `/v1/games/${accepted.body.gameId}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.speed, 'blitz');
    assert.equal(res.body.whiteHandle, 'alice-player');
    assert.equal(res.body.whiteRating, 1612.4);
    assert.equal(res.body.blackHandle, 'bob-player');
    assert.equal(res.body.blackRating, null);
  } finally {
    await h.close();
  }
});

test('GET /v1/games/:id reports null for a player it cannot name', async () => {
  const h = await startHarness();
  try {
    const alice = await h.makeUser('alice-player');
    const game = await h.json('POST', '/v1/games/bot', {
      token: alice.token, body: { level: 'club', variant: 'standard', timeControl: TIME, color: 'white' },
    });
    const users = h.repos.users;
    const findByIds = users.findByIds.bind(users);
    users.findByIds = async (ids) => (await findByIds(ids)).filter((u) => u.id === alice.userId);

    const res = await h.json('GET', `/v1/games/${game.body.id}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.whiteHandle, 'alice-player');
    assert.equal(res.body.blackHandle, null);
    assert.equal(res.body.blackRating, null);
  } finally {
    await h.close();
  }
});
