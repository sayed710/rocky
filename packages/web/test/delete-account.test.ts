import test from 'node:test';
import assert from 'node:assert/strict';
import { GambitClient } from '../src/api/client.js';
import { deletionProblem } from '../src/app/delete-account.js';
import { FakeTransport, empty, json } from './support/fake-transport.js';

const auth = { user: { id: 'u1', handle: 'mina', roles: ['user'] }, tokens: { accessToken: 'access', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00.000Z' } };

function signedIn(answer: () => ReturnType<typeof empty>): { client: GambitClient; transport: FakeTransport } {
  const transport = new FakeTransport(() => json(200, auth)).onEach(answer);
  const client = new GambitClient({ baseUrl: 'https://api.test', transport, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: 'none' }, sleep: async () => {}, now: () => 1000 });
  return { client, transport };
}

test('deleting the account sends the password as the signed-in player and signs out', async () => {
  const { client, transport } = signedIn(() => empty(204));
  await client.auth.login({ handle: 'mina', password: 'secret-password' });
  await client.auth.deleteAccount('secret-password');
  const call = transport.calls.at(-1)!;
  assert.deepEqual([call.method, call.url, call.body, call.credentials],
    ['POST', 'https://api.test/v1/auth/delete-account', JSON.stringify({ password: 'secret-password' }), 'include']);
  assert.equal(call.headers?.['authorization'], 'Bearer access');
  assert.equal(client.session.isAuthenticated, false);
  await assert.rejects(client.auth.deleteAccount('secret-password'));
});

test('a refused deletion keeps the player signed in and says what to do', async () => {
  const refused = (status: number, reason: string) => () => json(status, { error: { code: 'x', message: 'x', details: { reason } } });
  for (const [status, reason, says] of [[403, 'wrong_password', /wrong/], [403, 'no_password', /by email first/], [409, 'active_human_game', /resign/], [409, 'owns_team', /Hand it over/], [409, 'in_tournament', /Withdraw/]] as const) {
    const { client } = signedIn(refused(status, reason));
    await client.auth.login({ handle: 'mina', password: 'secret-password' });
    await assert.rejects(client.auth.deleteAccount('nope'), (error) => {
      assert.match(deletionProblem(error, false), says);
      assert.match(deletionProblem(error, true), /[\u0600-\u06ff]/);
      return true;
    });
    assert.equal(client.session.isAuthenticated, true);
  }
  assert.match(deletionProblem(new Error('offline'), false), /could not confirm/);
});
