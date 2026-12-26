import test from 'node:test';
import assert from 'node:assert/strict';
import { GambitClient } from '../src/api/client.js';
import { HttpError } from '../src/net/errors.js';
import { nameProblem, takeGoogleOutcome } from '../src/app/google-sign-in.js';
import { googleEnabled } from '../src/app/capabilities-nav.js';
import { FakeTransport, json } from './support/fake-transport.js';

function page(href: string): { doc: Document; shown: () => string } {
  const location = { href };
  const history = { state: { kept: true }, replaceState: (state: unknown, _: string, url: URL) => { assert.deepEqual(state, { kept: true }); location.href = url.href; } };
  return { doc: { defaultView: { location, history } } as unknown as Document, shown: () => location.href };
}

test('what Google answered is read once and leaves the rest of the address alone', () => {
  const { doc, shown } = page('https://chess.test/?google=taken&lang=ar#top');
  assert.equal(takeGoogleOutcome(doc), 'taken');
  assert.equal(shown(), 'https://chess.test/?lang=ar#top');
  assert.equal(takeGoogleOutcome(doc), null);
  const other = page('https://chess.test/?google=<script>');
  assert.equal(takeGoogleOutcome(other.doc), null);
});

test('the button waits for the server to say that it can send people to Google', () => {
  assert.equal(googleEnabled({ capabilities: { google: true } }), true);
  for (const answer of [{ capabilities: { google: false } }, {}, null, { capabilities: { google: 'yes' } }]) assert.equal(googleEnabled(answer), false);
});

test('choosing a name signs the newcomer in', async () => {
  const user = { id: 'u1', handle: 'Mina', roles: ['user'] };
  const transport = new FakeTransport(() => json(201, { user, tokens: { accessToken: 'access', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00.000Z' } }));
  const client = new GambitClient({ baseUrl: 'https://api.test', transport, now: () => 1000 });
  await client.auth.registerWithGoogle('Mina');
  const call = transport.calls[0]!;
  assert.deepEqual([call.method, call.url, call.body, call.credentials], ['POST', 'https://api.test/v1/auth/google/register', '{"handle":"Mina"}', 'include']);
  assert.equal(client.session.current?.user.handle, 'Mina');
});

test('a refused name says what to do', () => {
  const refused = (status: number, details?: Record<string, unknown>): HttpError => new HttpError({ status, code: 'x', message: 'x', details, retryable: false });
  for (const [error, says] of [
    [refused(409, { reason: 'google_expired' }), /too long/], [refused(409, { reason: 'google_taken' }), /already have/],
    [refused(409, { handle: 'taken' }), /Someone else/], [refused(422), /3 to 30/], [refused(429), /Wait/], [new Error('offline'), /connection/],
  ] as const) {
    assert.match(nameProblem(error, false), says);
    assert.match(nameProblem(error, true), /[\u0600-\u06ff]/);
  }
});
