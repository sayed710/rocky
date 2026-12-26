import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { publicWebOrigin } from '../email/config';

/**
 * Sign-in with Google: the authorization code flow with PKCE (ADR-0189). The browser only ever carries a code that is
 * useless without the client secret, and no script of Google's runs on our pages.
 */
export interface GoogleConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  /** Where the site is. Google sends the browser back to `/v1/auth/google/callback` there. */
  readonly publicWebOrigin: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Null when the owner has not set it up. One half of the pair alone is a mistake worth stopping for. */
export function resolveGoogleConfig(env: Environment = process.env): GoogleConfig | null {
  const clientId = env['GOOGLE_CLIENT_ID']?.trim();
  const clientSecret = env['GOOGLE_CLIENT_SECRET']?.trim();
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together');
  const origin = env['PUBLIC_WEB_ORIGIN']?.trim();
  if (!origin) throw new Error('PUBLIC_WEB_ORIGIN is required for sign-in with Google');
  return { clientId, clientSecret, publicWebOrigin: publicWebOrigin(origin, env['NODE_ENV'] === 'production') };
}

/** Who Google says is there. */
export interface GooglePerson {
  readonly subject: string;
  /** Google has verified it, at least once. */
  readonly email: string;
  /** Google runs this mailbox, so whoever is there owns it now. Elsewhere it may have changed hands since. */
  readonly ownsEmail: boolean;
}

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS: readonly unknown[] = ['https://accounts.google.com', 'accounts.google.com'];
const TIMEOUT_MS = 8_000;
/** How long someone may take on Google's page, and to choose a name afterwards. */
export const GOOGLE_COOKIE_TTL_SEC = 15 * 60;

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const random = (): string => randomBytes(32).toString('base64url');

export class GoogleSignIn {
  private readonly key: Buffer;

  constructor(
    private readonly config: GoogleConfig,
    secret: string,
    private readonly now: () => number,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.key = createHmac('sha256', secret).update('google-sign-in-cookie').digest();
  }

  /** The page of the site to go back to, saying how it went. */
  back(outcome: 'in' | 'name' | 'taken' | 'failed'): string {
    return `${this.config.publicWebOrigin}/?google=${outcome}`;
  }

  /** Where to send the browser, and the cookie value that proves later that it was this browser. `state` names the visit. */
  start(): { readonly url: string; readonly state: string; readonly cookie: string } {
    const [state, nonce, verifier] = [random(), random(), random()];
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: 'openid email',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return { url: url.toString(), state, cookie: this.seal('start', { state, nonce, verifier }) };
  }

  /** Trade the code for the person. Null for anything that does not add up; there is nothing to explain to a forger. */
  async finish(query: { readonly state: string | null; readonly code: string | null }, cookie: string | undefined): Promise<GooglePerson | null> {
    const started = this.open('start', cookie);
    const [state, nonce, verifier] = [text(started?.['state']), text(started?.['nonce']), text(started?.['verifier'])];
    if (!state || !nonce || !verifier || !query.code || query.state !== state) return null;
    let answer: unknown;
    try {
      const response = await this.fetcher(TOKEN_URL, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: query.code, code_verifier: verifier, redirect_uri: this.redirectUri,
          client_id: this.config.clientId, client_secret: this.config.clientSecret,
        }),
      });
      if (!response.ok) return null;
      answer = await response.json();
    } catch {
      return null;
    }
    return this.person(answer, nonce);
  }

  /**
   * The ID token came straight from Google over TLS, which stands in for checking its signature (OpenID Connect Core
   * 3.1.3.7, step 6). What it claims still has to be meant for us, for this attempt, and now.
   */
  private person(answer: unknown, nonce: string): GooglePerson | null {
    const token = text((answer as Record<string, unknown> | null)?.['id_token']);
    const claims = token && parseObject(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    if (!claims) return null;
    const [subject, email, expires] = [text(claims['sub']), text(claims['email']), claims['exp']];
    const valid = ISSUERS.includes(claims['iss']) && claims['aud'] === this.config.clientId && claims['nonce'] === nonce
      && typeof expires === 'number' && expires * 1000 > this.now() && claims['email_verified'] === true;
    return valid && subject && email
      ? { subject, email, ownsEmail: /@gmail\.com$/i.test(email) || text(claims['hd']) !== null }
      : null;
  }

  /** Remember a newcomer in their own browser while they choose a name. */
  remember(person: GooglePerson): string {
    return this.seal('name', { ...person });
  }

  recall(cookie: string | undefined): GooglePerson | null {
    const saved = this.open('name', cookie);
    const [subject, email] = [text(saved?.['subject']), text(saved?.['email'])];
    return subject && email ? { subject, email, ownsEmail: saved?.['ownsEmail'] === true } : null;
  }

  private get redirectUri(): string {
    return `${this.config.publicWebOrigin}/v1/auth/google/callback`;
  }

  private seal(purpose: 'start' | 'name', data: Record<string, unknown>): string {
    const body = Buffer.from(JSON.stringify({ ...data, purpose, until: this.now() + GOOGLE_COOKIE_TTL_SEC * 1000 })).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  private open(purpose: 'start' | 'name', cookie: string | undefined): Record<string, unknown> | null {
    const [body, signature] = (cookie ?? '').split('.');
    if (!body || !signature) return null;
    const [given, expected] = [Buffer.from(signature), Buffer.from(this.sign(body))];
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const data = parseObject(Buffer.from(body, 'base64url').toString('utf8'));
    return data && data['purpose'] === purpose && typeof data['until'] === 'number' && data['until'] > this.now() ? data : null;
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('base64url');
  }
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
