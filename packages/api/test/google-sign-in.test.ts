import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { GoogleSignIn, resolveGoogleConfig } from '../src/auth/google';
import { ScryptPasswordHasher } from '../src/auth/password';
import { DEFAULT_RATE_LIMIT } from '../src/config';
import { startHarness, verifyEmail, type Harness } from './helpers';

const SITE = 'https://chess.test';
const CONFIG = { clientId: 'our-client', clientSecret: 'our-secret', publicWebOrigin: SITE };
const T0 = 1_750_000_000_000;

type Claims = Record<string, unknown>;

/** Google, as far as our server can tell: it answers the code with whatever `claims` says. */
function fakeGoogle(claims: () => Claims) {
  const seen = { nonce: '', challenge: '', forms: [] as URLSearchParams[], status: 200 };
  const fetcher = (async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    const form = init.body as URLSearchParams;
    seen.forms.push(form);
    assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), seen.challenge);
    const payload = { iss: 'https://accounts.google.com', aud: CONFIG.clientId, exp: T0 / 1000 + 3600, nonce: seen.nonce, email_verified: true, ...claims() };
    return new Response(JSON.stringify({ id_token: `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s` }), { status: seen.status });
  }) as unknown as typeof fetch;
  let now = T0;
  return { seen, wait: (ms: number) => { now += ms; }, google: new GoogleSignIn(CONFIG, 'a secret of the server', () => now, fetcher) };
}

const cookieOf = (response: Response): string => response.headers.get('set-cookie')!.split(';')[0]!;

/** Open the sign-in page and come back from it, as a browser does. */
async function visitGoogle(h: Harness, seen: { nonce: string; challenge: string }, state?: string): Promise<{ to: string; cookie: string }> {
  const start = await fetch(`${h.baseUrl}/v1/auth/google`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  assert.match(start.headers.get('set-cookie')!, /^gambit_google_[\w-]{43}=[^;]+; HttpOnly; SameSite=Lax; Path=\/v1\/auth\/google; Max-Age=900/);
  const url = new URL(start.headers.get('location')!);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), `${SITE}/v1/auth/google/callback`);
  seen.nonce = url.searchParams.get('nonce')!;
  seen.challenge = url.searchParams.get('code_challenge')!;
  const back = await comeBack(h, state ?? url.searchParams.get('state')!, cookieOf(start));
  return { to: back.headers.get('location')!, cookie: back.headers.has('set-cookie') ? cookieOf(back) : '' };
}

async function comeBack(h: Harness, state: string, cookie: string): Promise<Response> {
  const back = await fetch(`${h.baseUrl}/v1/auth/google/callback?code=c&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
  assert.equal(back.status, 302);
  return back;
}

const chooseName = async (h: Harness, cookie: string, handle: string) => {
  const response = await fetch(`${h.baseUrl}/v1/auth/google/register`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ handle }),
  });
  return { status: response.status, body: await response.json() as any, cookie: cookieOf(response.headers.get('set-cookie') ? response : new Response(null, { headers: { 'set-cookie': 'none' } })) };
};

const refresh = async (h: Harness, cookie: string) => {
  const response = await fetch(`${h.baseUrl}/v1/auth/refresh`, { method: 'POST', headers: { cookie } });
  return { status: response.status, body: await response.json() as any };
};

test('a newcomer from Google chooses a name, and comes straight in the next time', async () => {
  const { google, seen } = fakeGoogle(() => ({ sub: 'g-1', email: 'mina@gmail.com' }));
  const h = await startHarness({}, { google });
  try {
    assert.equal((await h.json('GET', '/v1/capabilities')).body.capabilities.google, true);
    const first = await visitGoogle(h, seen);
    assert.equal(first.to, `${SITE}/?google=name`);
    assert.equal(seen.forms[0]!.get('client_secret'), CONFIG.clientSecret);

    assert.equal((await chooseName(h, first.cookie, 'guest-mina')).status, 409);
    assert.equal((await chooseName(h, first.cookie, 'a')).status, 422);
    const joined = await chooseName(h, first.cookie, 'Mina');
    assert.equal(joined.status, 201);
    assert.deepEqual(joined.body.user.roles, ['user']);
    const row = (await h.repos.users.findByHandle('Mina'))!;
    assert.ok(row.emailVerifiedAt, 'Google has already verified the address');
    assert.equal(await h.repos.users.getPasswordHash(row.id), null);
    // The same newcomer cannot make a second account with the cookie they still hold.
    const twice = await chooseName(h, first.cookie, 'Mina2');
    assert.deepEqual([twice.status, twice.body.error.details.reason], [409, 'google_taken']);

    const again = await visitGoogle(h, seen);
    assert.equal(again.to, `${SITE}/?google=in`);
    assert.equal((await refresh(h, again.cookie)).body.user.handle, 'Mina');
  } finally { await h.close(); }
});

test('a guest who continues with Google keeps their games', async () => {
  const { google, seen } = fakeGoogle(() => ({ sub: 'g-2', email: 'omar@gmail.com' }));
  const h = await startHarness({}, { google });
  try {
    const guest = await fetch(`${h.baseUrl}/v1/auth/guest`, { method: 'POST' });
    const { user } = await guest.json() as any;
    const { cookie } = await visitGoogle(h, seen);
    const joined = await chooseName(h, `${cookie}; ${cookieOf(guest)}`, 'Omar');
    assert.deepEqual([joined.status, joined.body.user.id], [201, user.id]);
    assert.equal((await refresh(h, cookieOf(guest))).status, 401);
  } finally { await h.close(); }
});

test('an account is joined to Google only when both sides are sure who owns the address', async () => {
  let claims: Claims = { sub: 'g-3', email: 'Nour@gmail.com' };
  const { google, seen } = fakeGoogle(() => claims);
  const h = await startHarness({}, { google });
  try {
    const register = async (handle: string, email: string) =>
      (await h.json('POST', '/v1/auth/register', { body: { handle, email, password: 'correct horse battery' } })).body.user.id as string;
    const nour = await register('Nour', 'nour@gmail.com');
    assert.equal((await visitGoogle(h, seen)).to, `${SITE}/?google=taken`, 'not verified here: it may be a trap set for them');
    await h.repos.users.markEmailVerified(nour, new Date(T0));
    const joined = await visitGoogle(h, seen);
    assert.equal(joined.to, `${SITE}/?google=in`);
    assert.equal((await refresh(h, joined.cookie)).body.user.id, nour);

    claims = { sub: 'g-4', email: 'nour@gmail.com' };
    assert.equal((await visitGoogle(h, seen)).to, `${SITE}/?google=taken`, 'one Google account for one player');

    const sara = await register('Sara', 'sara@old-company.test');
    await h.repos.users.markEmailVerified(sara, new Date(T0));
    claims = { sub: 'g-5', email: 'sara@old-company.test' };
    assert.equal((await visitGoogle(h, seen)).to, `${SITE}/?google=taken`, 'Google does not run that mailbox');
    claims = { ...claims, hd: 'old-company.test' };
    assert.equal((await visitGoogle(h, seen)).to, `${SITE}/?google=in`);
  } finally { await h.close(); }
});

test('an answer that was not meant for this browser, this site or now is refused', async () => {
  const person = { sub: 'g-6', email: 'eve@gmail.com' };
  let claims: Claims = person;
  const { google, seen, wait } = fakeGoogle(() => claims);
  const h = await startHarness({ rateLimit: { ...DEFAULT_RATE_LIMIT, enabled: false } }, { google });
  const failed = `${SITE}/?google=failed`;
  try {
    assert.equal((await visitGoogle(h, seen, 'another-state')).to, failed);
    assert.equal(seen.forms.length, 0, 'the code is not even spent');
    for (const wrong of [{ aud: 'another-site' }, { iss: 'https://evil.test' }, { nonce: 'old' }, { exp: T0 / 1000 - 1 }, { email_verified: false }, { sub: '' }]) {
      claims = { ...person, ...wrong };
      assert.equal((await visitGoogle(h, seen)).to, failed, JSON.stringify(wrong));
    }
    claims = person;
    seen.status = 400;
    assert.equal((await visitGoogle(h, seen)).to, failed);
    seen.status = 200;
    // Without the cookie, as when someone is lured to a prepared link.
    const lured = await fetch(`${h.baseUrl}/v1/auth/google/callback?code=c&state=s`, { redirect: 'manual' });
    assert.equal(lured.headers.get('location'), failed);

    const { cookie } = await visitGoogle(h, seen);
    const [body, signature] = cookie.slice('gambit_google='.length).split('.');
    const forged = Buffer.from(Buffer.from(body!, 'base64url').toString().replace('eve@', 'ceo@')).toString('base64url');
    assert.equal((await chooseName(h, `gambit_google=${forged}.${signature}`, 'Eve')).body.error.details.reason, 'google_expired');
    wait(16 * 60 * 1000);
    assert.equal((await chooseName(h, cookie, 'Eve')).body.error.details.reason, 'google_expired');
  } finally { await h.close(); }
});

test('two tabs on their way to Google do not disturb each other', async () => {
  const { google, seen } = fakeGoogle(() => ({ sub: 'g-8', email: 'laila@gmail.com' }));
  const h = await startHarness({}, { google });
  try {
    const visits = await Promise.all([1, 2].map(async () => {
      const start = await fetch(`${h.baseUrl}/v1/auth/google`, { redirect: 'manual' });
      return { asked: new URL(start.headers.get('location')!).searchParams, cookie: cookieOf(start) };
    }));
    const jar = visits.map(({ cookie }) => cookie).join('; ');
    for (const { asked, cookie } of visits) {
      seen.nonce = asked.get('nonce')!;
      seen.challenge = asked.get('code_challenge')!;
      assert.equal((await comeBack(h, asked.get('state')!, jar)).headers.get('location'), `${SITE}/?google=name`);
      assert.equal((await comeBack(h, asked.get('state')!, jar.replace(cookie, ''))).headers.get('location'), `${SITE}/?google=failed`);
    }
    const strange = await comeBack(h, 'x=1; Domain=evil.test\r\nX-Evil: 1', jar);
    assert.deepEqual([strange.headers.get('location'), strange.headers.get('set-cookie')], [`${SITE}/?google=failed`, null]);
  } finally { await h.close(); }
});

test('an address that Google does not run is still ours to verify', async () => {
  const { google, seen } = fakeGoogle(() => ({ sub: 'g-9', email: 'adam@old-company.test' }));
  const h = await startHarness({}, { google });
  try {
    const { cookie } = await visitGoogle(h, seen);
    assert.equal((await chooseName(h, cookie, 'Adam')).status, 201);
    assert.equal((await h.repos.users.findByHandle('Adam'))!.emailVerifiedAt, null);
    await verifyEmail(h, 'adam@old-company.test');
    assert.ok((await h.repos.users.findByHandle('Adam'))!.emailVerifiedAt);
  } finally { await h.close(); }
});

test('someone without a password sets one by email before they can delete their account', async () => {
  const { google, seen } = fakeGoogle(() => ({ sub: 'g-7', email: 'hana@gmail.com' }));
  const h = await startHarness({}, { google });
  try {
    const { cookie } = await visitGoogle(h, seen);
    const token = (await chooseName(h, cookie, 'Hana')).body.tokens.accessToken as string;
    const remove = (password: string) => h.json('POST', '/v1/auth/delete-account', { token, body: { password } });
    const refused = await remove('Hana');
    assert.deepEqual([refused.status, refused.body.error.details.reason], [403, 'no_password'], 'their name is no secret');
    await h.repos.users.setPassword((await h.repos.users.findByHandle('Hana'))!.id, await new ScryptPasswordHasher({ N: 1024 }).hash('correct horse battery'));
    assert.equal((await remove('Hana')).status, 403);
    assert.equal((await remove('correct horse battery')).status, 204);
    assert.equal((await visitGoogle(h, seen)).to, `${SITE}/?google=name`, 'Google no longer opens the deleted account');
  } finally { await h.close(); }
});

test('without its keys the site offers no sign-in with Google, and half a pair stops the server', async () => {
  const h = await startHarness();
  try {
    assert.equal((await h.json('GET', '/v1/auth/google')).status, 503);
    assert.equal((await h.json('GET', '/v1/capabilities')).body.capabilities.google, false);
  } finally { await h.close(); }
  assert.equal(resolveGoogleConfig({}), null);
  assert.throws(() => resolveGoogleConfig({ GOOGLE_CLIENT_ID: 'x' }), /together/);
  assert.throws(() => resolveGoogleConfig({ GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' }), /PUBLIC_WEB_ORIGIN/);
  assert.deepEqual(resolveGoogleConfig({ GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y', PUBLIC_WEB_ORIGIN: `${SITE}/` }),
    { clientId: 'x', clientSecret: 'y', publicWebOrigin: SITE });
});
