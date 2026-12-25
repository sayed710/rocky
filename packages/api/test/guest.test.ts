import test from 'node:test';
import assert from 'node:assert/strict';
import { DuplicateUserError } from '@chess-platform/persistence';
import { startHarness } from './helpers';
import type { Harness } from './helpers';
import { DEFAULT_RATE_LIMIT } from '../src/config';

const BLITZ = { kind: 'increment', initialMs: 180_000, incrementMs: 2_000, delayMs: 0 };
const DAILY = { kind: 'daily', initialMs: 86_400_000, incrementMs: 0, delayMs: 0 };

const guest = async (h: Harness) => {
  const res = await h.json('POST', '/v1/auth/guest');
  assert.equal(res.status, 201);
  return {
    id: res.body.user.id as string, handle: res.body.user.handle as string,
    token: res.body.tokens.accessToken as string, refreshToken: res.body.tokens.refreshToken as string,
    user: res.body.user, cookie: res.headers.get('set-cookie')!.split(';')[0]!,
  };
};
const seek = (h: Harness, token: string, extra: object = {}) => h.json('POST', '/v1/seeks', {
  token, body: { variant: 'standard', timeControl: BLITZ, rated: false, ...extra },
});
const refusedAsGuest = (res: { status: number; body: any }) => {
  assert.equal(res.status, 403);
  assert.equal(res.body.error.details.reason, 'guest');
};
const withServer = (name: string, run: (h: Harness) => Promise<void>, config: Parameters<typeof startHarness>[0] = {}) =>
  test(name, async () => {
    const h = await startHarness(config);
    try { await run(h); } finally { await h.close(); }
  });

withServer('a guest gets a name of their own, and plays the computer and other people', async (h) => {
  const one = await guest(h);
  const two = await guest(h);
  assert.match(one.handle, /^Guest-[0-9a-f]{8}$/);
  assert.notEqual(one.handle, two.handle);
  assert.deepEqual(one.user.roles, ['guest']);
  assert.equal((await h.json('GET', '/v1/users/me', { token: one.token })).body.handle, one.handle);

  const bot = await h.json('POST', '/v1/games/bot', { token: one.token, body: { level: 'stockfish-1', variant: 'standard', timeControl: BLITZ } });
  assert.equal(bot.status, 200);

  const offered = await seek(h, one.token);
  assert.equal(offered.status, 201);
  const accepted = await h.json('POST', `/v1/seeks/${offered.body.id}/accept`, { token: two.token });
  assert.equal(accepted.status, 200);
  assert.ok(accepted.body.gameId);
});

withServer('a guest plays neither rated nor daily games, whoever offers them', async (h) => {
  const member = await h.makeUser('alice');
  const visitor = await guest(h);
  refusedAsGuest(await seek(h, visitor.token, { rated: true }));
  refusedAsGuest(await h.json('POST', '/v1/seeks', { token: visitor.token, body: { variant: 'standard', timeControl: BLITZ } }));
  refusedAsGuest(await seek(h, visitor.token, { timeControl: DAILY }));
  refusedAsGuest(await h.json('POST', '/v1/games/bot', { token: visitor.token, body: { level: 'stockfish-1', variant: 'standard', timeControl: DAILY } }));
  for (const extra of [{ rated: true }, { timeControl: DAILY }]) {
    const offered = await seek(h, member.token, extra);
    assert.equal(offered.status, 201);
    refusedAsGuest(await h.json('POST', `/v1/seeks/${offered.body.id}/accept`, { token: visitor.token }));
  }
});

withServer('a guest may ask for a rematch, and challenge nobody else by name', async (h) => {
  const member = await h.makeUser('alice');
  const visitor = await guest(h);
  refusedAsGuest(await seek(h, visitor.token, { opponent: 'alice' }));
  const offered = await seek(h, member.token);
  assert.equal((await h.json('POST', `/v1/seeks/${offered.body.id}/accept`, { token: visitor.token })).status, 200);
  assert.equal((await seek(h, visitor.token, { opponent: 'alice' })).status, 201);
});

withServer('everything that needs an account refuses a guest and says why', async (h) => {
  await h.makeUser('alice');
  const { token } = await guest(h);
  refusedAsGuest(await h.json('POST', '/v1/messages/conversations', { token, body: {} }));
  refusedAsGuest(await h.json('POST', '/v1/social/follows/00000000-0000-4000-8000-000000000001', { token }));
  refusedAsGuest(await h.json('POST', '/v1/teams', { token, body: { slug: 'guests', name: 'Guests' } }));
  refusedAsGuest(await h.json('POST', '/v1/tournaments', { token, body: {} }));
});

withServer('registering keeps the guest account, its games and its id', async (h) => {
  const visitor = await guest(h);
  await h.json('POST', '/v1/games/bot', { token: visitor.token, body: { level: 'stockfish-1', variant: 'standard', timeControl: BLITZ } });
  const body = { handle: 'nora', password: 'passw0rd!!', email: 'nora@example.test' };
  const registered = await h.json('POST', '/v1/auth/register', { body, headers: { cookie: visitor.cookie } });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.user.id, visitor.id);
  assert.equal(registered.body.user.handle, 'nora');
  assert.deepEqual(registered.body.user.roles, ['user']);
  assert.equal((await h.json('GET', '/v1/users/nora/games')).body.length, 1);
  assert.equal((await h.json('GET', `/v1/users/${visitor.handle}`)).status, 404);
  assert.equal((await seek(h, registered.body.tokens.accessToken, { rated: true })).status, 201);
  // The session it was a guest in is over, and can neither be used nor upgraded a second time.
  assert.equal((await h.json('POST', '/v1/auth/refresh', { headers: { cookie: visitor.cookie } })).status, 401);
  const second = await h.json('POST', '/v1/auth/register', {
    body: { ...body, handle: 'omar', email: 'omar@example.test' }, headers: { cookie: visitor.cookie },
  });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.user.id, visitor.id);
});

withServer('a client without cookies keeps its guest by sending the refresh token', async (h) => {
  const visitor = await guest(h);
  const body = { handle: 'nora', password: 'passw0rd!!', email: 'nora@example.test' };
  assert.equal((await h.json('POST', '/v1/auth/register', { body: { ...body, refreshToken: 7 } })).status, 422);
  const registered = await h.json('POST', '/v1/auth/register', { body: { ...body, refreshToken: visitor.refreshToken } });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.user.id, visitor.id);
});

withServer('a guest name that is taken is drawn again, but not for ever', async (h) => {
  const users = h.repos.users;
  const create = users.createGuest.bind(users);
  let taken = 2;
  users.createGuest = async (user) => {
    if (taken-- > 0) throw new DuplicateUserError();
    return create(user);
  };
  await guest(h);
  assert.equal(taken, -1);
  taken = Infinity;
  assert.equal((await h.json('POST', '/v1/auth/guest')).status, 500);
});

withServer('a taken name leaves the guest as they were', async (h) => {
  await h.makeUser('alice');
  const visitor = await guest(h);
  const res = await h.json('POST', '/v1/auth/register', {
    body: { handle: 'Alice', password: 'passw0rd!!', email: 'a2@example.test' }, headers: { cookie: visitor.cookie },
  });
  assert.equal(res.status, 409);
  assert.deepEqual((await h.json('GET', '/v1/users/me', { token: visitor.token })).body.roles, ['guest']);
});

withServer('registering in a browser that holds a member session makes a second account', async (h) => {
  const register = (handle: string, headers: Record<string, string> = {}) => h.json('POST', '/v1/auth/register', {
    body: { handle, password: 'passw0rd!!', email: `${handle}@example.test` }, headers,
  });
  const first = await register('alice');
  const second = await register('bob', { cookie: first.headers.get('set-cookie')!.split(';')[0]! });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.user.id, first.body.user.id);
});

withServer('nobody can register a name that reads as a guest', async (h) => {
  const res = await h.json('POST', '/v1/auth/register', {
    body: { handle: 'gUest-1', password: 'passw0rd!!', email: 'g@example.test' },
  });
  assert.equal(res.status, 409);
});

withServer('one address can start only so many guests', async (h) => {
  await guest(h);
  assert.equal((await h.json('POST', '/v1/auth/guest')).status, 429);
}, { rateLimit: { ...DEFAULT_RATE_LIMIT, guest: { perIp: { maxRequests: 1, windowMs: 60_000 } } } });
