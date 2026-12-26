import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Game } from '@chess-platform/game';
import { DELETED_HANDLE_PREFIX, uuidv7 } from '@chess-platform/persistence';
import { startHarness, type Harness } from './helpers';

const PASSWORD = 'correct horse battery';

async function player(h: Harness, handle: string): Promise<{ id: string; token: string; refreshToken: string }> {
  const { status, body } = await h.json('POST', '/v1/auth/register', { body: { handle, password: PASSWORD, email: `${handle}@example.test` } });
  assert.equal(status, 201);
  return { id: body.user.id, token: body.tokens.accessToken, refreshToken: body.tokens.refreshToken };
}

const remove = (h: Harness, token: string, password = PASSWORD) =>
  h.json('POST', '/v1/auth/delete-account', { token, body: { password } });

test('a deleted account has no name, no address and no way back in', async () => {
  const h = await startHarness();
  try {
    const mina = await player(h, 'Mina');
    const response = await remove(h, mina.token);
    assert.equal(response.status, 204);

    const row = (await h.repos.users.findById(mina.id))!;
    assert.match(row.handle, new RegExp(`^${DELETED_HANDLE_PREFIX}[0-9a-f]{16}$`));
    assert.deepEqual([row.email, row.emailHash, row.emailVerifiedAt, row.country], [null, null, null, null]);
    assert.equal((await h.json('GET', '/v1/users/Mina')).status, 404);
    assert.equal((await h.json('GET', `/v1/users/${row.handle}`)).status, 404);
    assert.equal((await h.json('POST', '/v1/auth/login', { body: { handle: 'Mina', password: PASSWORD } })).status, 401);
    assert.equal((await h.json('POST', '/v1/auth/refresh', { body: { refreshToken: mina.refreshToken } })).status, 401);
    assert.equal(h.repos.audit.withAction('auth.delete').length, 1);

    // The name stays out of reach, whatever its case. The address is free again.
    const again = (handle: string) => h.json('POST', '/v1/auth/register', { body: { handle, password: PASSWORD, email: 'Mina@example.test' } });
    assert.equal((await again('mina')).status, 409);
    assert.equal((await again('Deleted-player')).status, 409);
    assert.equal((await again('Mina2')).status, 201);
  } finally { await h.close(); }
});

test('deleting asks for the password, and a wrong one does not end the session', async () => {
  const h = await startHarness();
  try {
    const omar = await player(h, 'Omar');
    const wrong = await remove(h, omar.token, 'not the password');
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error.details.reason, 'wrong_password');
    assert.equal((await h.json('GET', '/v1/users/me', { token: omar.token })).status, 200);
    assert.equal(h.repos.audit.withAction('auth.delete.fail').length, 1);
    assert.equal((await h.json('POST', '/v1/auth/delete-account', { body: { password: PASSWORD } })).status, 401);
  } finally { await h.close(); }
});

test('an opponent is not left behind in a running game', async () => {
  const h = await startHarness();
  try {
    const [nour, sara] = [await player(h, 'Nour'), await player(h, 'Sara')];
    const gameId = uuidv7();
    const { events } = Game.create({
      gameId, variant: 'standard', timeControl: { kind: 'sudden_death', initialMs: 300_000, incrementMs: 0, delayMs: 0 }, players: { white: nour.id, black: sara.id }, rated: false, at: 1,
    });
    await h.repos.events.append(gameId, -1, events);
    const refused = await remove(h, nour.token);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.details.reason, 'active_human_game');
    assert.ok(await h.repos.users.findByHandle('Nour'));
  } finally { await h.close(); }
});

test('a team is handed over and a tournament left before the player goes', async () => {
  const h = await startHarness();
  try {
    const hana = await player(h, 'Hana');
    for (const reason of ['owns_team', 'in_tournament', 'active_human_game'] as const) {
      h.repos.users.deletionBlock = reason;
      const refused = await remove(h, hana.token);
      assert.deepEqual([refused.status, refused.body.error.details.reason], [409, reason]);
    }
    assert.equal((await h.json('GET', '/v1/users/me', { token: hana.token })).status, 200);
  } finally { await h.close(); }
});

test('a finished deletion is not reported as a failure', async () => {
  const h = await startHarness();
  try {
    const laila = await player(h, 'Laila');
    h.repos.audit.record = async () => { throw new Error('audit is down'); };
    assert.equal((await remove(h, laila.token)).status, 204);
    assert.equal((await h.json('GET', '/v1/users/Laila')).status, 404);
  } finally { await h.close(); }
});

test('a token that outlives its account opens no tournament place', async () => {
  const h = await startHarness();
  try {
    const adam = await player(h, 'Adam');
    assert.equal((await remove(h, adam.token)).status, 204);
    const place = await h.json('POST', `/v1/tournaments/${uuidv7()}/participants`, { token: adam.token, body: {} });
    assert.deepEqual([place.status, place.body.error.message], [404, 'user not found']);
  } finally { await h.close(); }
});
