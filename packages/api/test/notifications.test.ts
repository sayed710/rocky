import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createPublicKey, randomBytes, verify } from 'node:crypto';
import { InMemoryNotificationsRepository } from '@chess-platform/persistence';
import type { NewNotification } from '@chess-platform/persistence';
import { pushText } from '../src/notifications/text.js';
import { encryptPush, isPushEndpoint, isPushKey, sendPush, vapidAuthorization, vapidKeys } from '../src/notifications/web-push.js';
import { PushWorker } from '../src/notifications/worker.js';
import { startHarness, START_MS, TEST_SECRET } from './helpers.js';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc';
const browserKeys = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') };
};

test('a push message is sealed exactly as RFC 8291 shows', () => {
  const sealed = encryptPush(Buffer.from('When I grow up, I want to be a watermelon'), {
    endpoint: ENDPOINT, auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  }, Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'));
  assert.equal(sealed.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  assert.throws(() => encryptPush(Buffer.alloc(4000), { endpoint: ENDPOINT, ...browserKeys() }), RangeError);
});

test('our signature names the push service and can be checked with the key browsers get', () => {
  const keys = vapidKeys(TEST_SECRET);
  assert.equal(vapidKeys(TEST_SECRET).publicKey, keys.publicKey);
  assert.notEqual(vapidKeys('another secret').publicKey, keys.publicKey);
  const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(vapidAuthorization(ENDPOINT, 'https://morphy.example', keys, START_MS))!;
  assert.equal(key, keys.publicKey);
  const [header, claims, signature] = token!.split('.') as [string, string, string];
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url').toString()),
    { aud: 'https://fcm.googleapis.com', exp: START_MS / 1000 + 12 * 3600, sub: 'https://morphy.example' });
  const point = Buffer.from(key!, 'base64url');
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
});

test('only the push services of browsers are called', () => {
  for (const ok of [ENDPOINT, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-db5p.notify.windows.com/w/?token=x', 'https://web.push.apple.com/x']) {
    assert.ok(isPushEndpoint(ok), ok);
  }
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.test/x',
    'https://evilpush.apple.com/x', 'https://169.254.169.254/latest', 'https://localhost/x', 'not a url', `${ENDPOINT}${'x'.repeat(1000)}`]) {
    assert.ok(!isPushEndpoint(bad), bad);
  }
  const { p256dh, auth } = browserKeys();
  assert.ok(isPushKey(p256dh, auth));
  assert.ok(!isPushKey(p256dh, 'short'));
  assert.ok(!isPushKey(auth, auth));
});

test('a refused, expired and accepted push are told apart', async () => {
  const calls: RequestInit[] = [];
  const send = (status: number) => sendPush({ endpoint: ENDPOINT, ...browserKeys() }, { payload: { title: 'Hi' }, topic: 'abc', ttlSec: 60 },
    { keys: vapidKeys(TEST_SECRET), subject: 'https://morphy.example' }, START_MS, undefined,
    async (_url, init) => { calls.push(init!); return new Response(null, { status }); });
  assert.deepEqual([await send(201), await send(410), await send(404), await send(403), await send(429)], ['sent', 'gone', 'gone', 403, 429]);
  assert.equal(calls[0]!.redirect, 'manual');
  assert.equal((calls[0]!.headers as Record<string, string>)['TTL'], '60');
});

test('every kind has words and a page in both languages', () => {
  const entry = { id: '1', userId: 'me', subject: 'abc', actorId: 'x', createdAt: new Date(), readAt: null };
  const say = (kind: NewNotification['kind'], detail: string | null, locale: string) => pushText({ ...entry, kind, detail }, 'Rana', locale);
  assert.deepEqual(say('turn', 'Nf3', 'en'), { title: 'Your move', body: 'Rana played Nf3', url: '/game/abc', tag: 'abc', lang: 'en', dir: 'ltr' });
  assert.equal(say('turn', null, 'en').body, 'Your game with Rana has started, and you move first');
  assert.equal(say('ended', 'won', 'en').body, 'You won against Rana');
  assert.deepEqual([say('message', null, 'en').url, say('follow', null, 'en').url, say('challenge', null, 'en').url], ['/messages/abc', '/profile/Rana', '/']);
  assert.equal(say('turn', 'Nf3', 'ar').dir, 'rtl');
  for (const kind of ['turn', 'hurry', 'started', 'ended', 'challenge', 'message', 'follow'] as const) {
    for (const locale of ['en', 'ar']) assert.doesNotMatch(Object.values(say(kind, null, locale)).join(), /undefined|null/);
  }
});

test('the worker tells a device once, after giving the page time to show it', async () => {
  const notifications = new InMemoryNotificationsRepository();
  let now = START_MS;
  const sent: { endpoint: string; body: string }[] = [], warned: string[] = [];
  let answer: 'sent' | 'gone' | 500 = 'sent';
  const worker = new PushWorker({
    notifications, clock: { now: () => now }, logger: { warn: (message) => { warned.push(message); } }, keys: vapidKeys(TEST_SECRET), subject: 'https://morphy.example',
    users: { findByIds: async (ids) => ids.map((id) => ({ id, handle: 'Rana' }) as never) },
  }, 1, async (target, message) => { sent.push({ endpoint: target.endpoint, body: (message.payload as { body: string }).body }); return answer; });
  const put = (subject: string, userId = 'me') => notifications.put({ userId, kind: 'message', subject, actorId: 'rana', at: new Date(now) });
  for (const [endpoint, userId, locale] of [['one', 'me', 'en'], ['two', 'me', 'ar'], ['three', 'other', 'en']] as const) {
    await notifications.subscribe({ endpoint: `https://push.test/${endpoint}`, userId, p256dh: '', auth: '', locale });
  }

  await put('a');
  await worker.pass();
  assert.equal(sent.length, 0, 'the page may still show it');
  now += 40_000;
  await worker.pass();
  await worker.pass();
  assert.deepEqual(sent.map(({ endpoint, body }) => [endpoint.slice(-3), body]).sort(), [['one', 'From Rana'], ['two', 'من Rana']]);

  await put('b');
  await notifications.markRead('me', new Date(now), 'b');
  await put('c');
  now += 2 * 3_600_000;
  await worker.pass();
  assert.equal(sent.length, 2, 'neither what was read nor old news');

  answer = 500;
  await put('d');
  now += 40_000;
  for (const wait of [0, 29_000, 1_000, 119_000, 1_000, 600_000]) {
    now += wait;
    await worker.pass();
  }
  assert.equal(sent.length, 2 + 3 * 2, 'a busy push service is asked twice more, not over and over');
  assert.equal(warned.length, 2);
  answer = 'gone';
  await put('e');
  now += 40_000;
  await worker.pass();
  assert.deepEqual(await notifications.subscriptions(['me']), []);
  assert.equal((await notifications.subscriptions(['other'])).length, 1);
});

test('the bell hears of a challenge, a message and a follower, and forgets what is over', async () => {
  const h = await startHarness();
  try {
    const me = await h.makeUser('bell_me'), rana = await h.makeUser('bell_rana');
    const items = async (lang = 'en', token = me.token) => (await h.json('GET', `/v1/me/notifications?lang=${lang}`, { token })).body.items as { kind: string; title: string; body: string; url: string; read: boolean; subject: string }[];
    const read = (body: object) => h.json('POST', '/v1/me/notifications/read', { token: me.token, body });
    assert.equal((await h.json('GET', '/v1/me/notifications')).status, 401);

    const challenge = { variant: 'standard', timeControl: { kind: 'sudden_death', initialMs: 300_000, incrementMs: 0, delayMs: 0 }, rated: false, opponent: 'bell_me' };
    const seek = await h.json('POST', '/v1/seeks', { token: rana.token, body: challenge });
    assert.equal(seek.status, 201);
    assert.deepEqual((await items()).map(({ kind, body, url, read: seen }) => [kind, body, url, seen]), [['challenge', 'bell_rana wants to play you', '/', false]]);
    await h.json('DELETE', `/v1/seeks/${seek.body.id}`, { token: rana.token });
    assert.deepEqual(await items(), [], 'called off');
    const again = await h.json('POST', '/v1/seeks', { token: rana.token, body: challenge });
    assert.equal((await h.json('POST', `/v1/seeks/${again.body.id}/accept`, { token: me.token })).status, 200);
    assert.deepEqual(await items(), [], 'accepted');

    assert.equal((await h.json('POST', `/v1/social/follows/${me.userId}`, { token: rana.token })).status, 200);
    const conversation = await h.json('POST', '/v1/messages/conversations', { token: rana.token, body: { playerId: me.userId } });
    const write = (token: string) => h.json('POST', `/v1/messages/conversations/${conversation.body.id}/messages`, { token, body: { body: 'hello' } });
    h.clock.advance(1);
    assert.equal((await write(rana.token)).status, 201);
    assert.deepEqual((await items('ar')).map(({ kind, title }) => [kind, title]), [['message', 'رسالة جديدة'], ['follow', 'متابع جديد']]);
    assert.deepEqual(await items('en', rana.token), [], 'nobody hears of their own message');

    assert.equal((await h.json('POST', `/v1/messages/conversations/${conversation.body.id}/read`, { token: me.token })).status, 200);
    assert.deepEqual((await items()).map((item) => item.read), [true, false], 'a conversation that was read is no news');
    await write(rana.token);
    assert.equal((await read({ subject: rana.userId })).status, 204);
    assert.deepEqual((await items()).map((item) => [item.kind, item.read]), [['message', false], ['follow', true]]);
    assert.equal((await read({})).status, 204);
    assert.ok((await items()).every((item) => item.read));
    assert.equal((await read({ subject: 'x' })).status, 422);
  } finally {
    await h.close();
  }
});

test('a browser subscribes with real keys of a real push service', async () => {
  const h = await startHarness();
  try {
    const { userId, token } = await h.makeUser('push_me');
    const subscribe = (change: object) => h.json('POST', '/v1/me/push', { token, body: { endpoint: ENDPOINT, ...browserKeys(), locale: 'ar', ...change } });
    assert.equal((await subscribe({ endpoint: 'https://internal.example/x' })).status, 422);
    assert.equal((await subscribe({ p256dh: 'nonsense' })).status, 422);
    assert.equal((await subscribe({ locale: 'fr' })).status, 422);
    assert.equal((await subscribe({})).status, 204);
    assert.deepEqual((await h.repos.notifications.subscriptions([userId])).map((row) => [row.endpoint, row.locale]), [[ENDPOINT, 'ar']]);
    assert.equal((await h.json('GET', '/v1/me/notifications', { token })).body.pushKey, vapidKeys(TEST_SECRET).publicKey);
  } finally {
    await h.close();
  }
});
