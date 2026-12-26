/**
 * Web Push with nothing but `node:crypto`: a message only the browser can read (RFC 8291, `aes128gcm`), signed so that
 * the browser's push service knows who sent it (RFC 8292, VAPID).
 */
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto';

const CURVE = 'prime256v1';
const TOKEN_TTL_SEC = 12 * 3600;
const RECORD_SIZE = 4096;
/** What a push service must accept, less the 103 bytes that encryption adds. */
const MAX_PAYLOAD = RECORD_SIZE - 103;
const REQUEST_TIMEOUT_MS = 10_000;

export interface PushTarget {
  readonly endpoint: string;
  /** The browser's public key and shared secret, in base64url. */
  readonly p256dh: string;
  readonly auth: string;
}

export interface VapidKeys {
  /** The uncompressed point in base64url. Browsers want it as `applicationServerKey`. */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

/**
 * The key pair is worked out from the server's token secret, so push needs no setup of its own. A new secret makes a
 * new pair: browsers notice that at the next visit and subscribe again.
 */
export function vapidKeys(secret: string): VapidKeys {
  const scalar = Buffer.from(hkdfSync('sha256', secret, '', 'morphy web push vapid v1', 32));
  const ecdh = createECDH(CURVE);
  ecdh.setPrivateKey(scalar);
  const point = ecdh.getPublicKey();
  const jwk = {
    kty: 'EC', crv: 'P-256', d: scalar.toString('base64url'),
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  };
  return { publicKey: point.toString('base64url'), privateKey: createPrivateKey({ key: jwk, format: 'jwk' }) };
}

/** `Authorization` for one push service. `subject` is where its operator can reach us. */
export function vapidAuthorization(endpoint: string, subject: string, keys: VapidKeys, nowMs: number): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + TOKEN_TTL_SEC, sub: subject };
  const token = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const signature = sign('sha256', Buffer.from(token), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${token}.${signature.toString('base64url')}, k=${keys.publicKey}`;
}

/** Seal a message for one browser. `salt` and `ephemeral` are for tests; each message has its own. */
export function encryptPush(payload: Buffer, target: PushTarget, salt = randomBytes(16), ephemeral?: Buffer): Buffer {
  if (payload.length > MAX_PAYLOAD) throw new RangeError('push message too long');
  const browserKey = Buffer.from(target.p256dh, 'base64url');
  const ecdh = createECDH(CURVE);
  if (ephemeral) ecdh.setPrivateKey(ephemeral); else ecdh.generateKeys();
  const ourKey = ecdh.getPublicKey();
  const derive = (key: Buffer, by: Buffer, info: Buffer | string, length: number): Buffer => Buffer.from(hkdfSync('sha256', key, by, info, length));
  const input = derive(ecdh.computeSecret(browserKey), Buffer.from(target.auth, 'base64url'),
    Buffer.concat([Buffer.from('WebPush: info\0'), browserKey, ourKey]), 32);
  const cipher = createCipheriv('aes-128-gcm', derive(input, salt, 'Content-Encoding: aes128gcm\0', 16), derive(input, salt, 'Content-Encoding: nonce\0', 12));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_SIZE);
  // The 2 closes the last record, and there is only one.
  return Buffer.concat([salt, size, Buffer.from([ourKey.length]), ourKey, cipher.update(payload), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

const PUSH_HOSTS = /^(?:fcm\.googleapis\.com|jmt17\.google\.com|(?:[\w-]+\.)*push\.services\.mozilla\.com|(?:[\w-]+\.)+notify\.windows\.com|(?:[\w-]+\.)*push\.apple\.com)$/;

/** A browser hands us an address for our server to call, so it may only be that of a browser's own push service. */
export function isPushEndpoint(value: string): boolean {
  if (value.length > 1000 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.port === '' && !url.username && !url.password && PUSH_HOSTS.test(url.hostname);
}

/** True for what a browser really makes: a point on the curve, and 16 bytes. */
export function isPushKey(p256dh: string, auth: string): boolean {
  try {
    const ecdh = createECDH(CURVE);
    ecdh.generateKeys();
    ecdh.computeSecret(Buffer.from(p256dh, 'base64url'));
    return p256dh.length <= 100 && Buffer.from(auth, 'base64url').length === 16;
  } catch {
    return false;
  }
}

export interface PushMessage {
  readonly payload: object;
  /** A later message about the same thing replaces one that was not delivered yet. At most 32 letters and digits. */
  readonly topic: string;
  readonly ttlSec: number;
}

/** Send one message. `gone` means the browser will never take another. */
export async function sendPush(
  target: PushTarget, message: PushMessage, sender: { readonly keys: VapidKeys; readonly subject: string }, nowMs: number, signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<'sent' | 'gone' | number> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await request(target.endpoint, {
    method: 'POST',
    redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      Authorization: vapidAuthorization(target.endpoint, sender.subject, sender.keys, nowMs),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: String(message.ttlSec), Urgency: 'high', Topic: message.topic,
    },
    body: new Uint8Array(encryptPush(Buffer.from(JSON.stringify(message.payload)), target)),
  });
  await response.body?.cancel();
  // Not 403: that is about our signature, and Apple says it for a contact address it does not like.
  if ([404, 410].includes(response.status)) return 'gone';
  return response.ok ? 'sent' : response.status;
}
