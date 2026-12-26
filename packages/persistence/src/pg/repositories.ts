import { lockPlayerPair } from './pair-lock';
/**
 * @packageDocumentation
 * Postgres implementations of the repository contracts in `../repositories`.
 * Hand-written SQL (no ORM); controlled-value columns are guarded by lookup-table
 * FKs and CHECK constraints in the schema, so string casts here are safe.
 */

import type { Pool, PoolClient } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { abortableQuery, borrowClient } from './abortable-client';
import type { ArenaSnapshot } from '@chess-platform/tournament';
import type { Variant } from '@chess-platform/core';
import type { ResultString, Termination, TimeControl, GameEvent, AdjudicationStartedEvent } from '@chess-platform/game';
import { composeCreationAdjudication } from './adjudication-store';
import { acquireGameLockAndCheckIsolation } from './adjudication-helpers';
import type {
  GameStart,
  GameSummaryRow,
  AccountDeletion,
  GamesRepository,
  NewSeek,
  NewSession,
  NewUser,
  RatedGameRow,
  SeatRatings,
  RatingRow,
  RatingsRepository,
  Role,
  SeekColor,
  SeekAcceptor,
  GameStarter,
  SeekRow,
  SeeksRepository,
  SessionRow,
  SessionRotationResult,
  SessionsRepository,
  Speed,
  TournamentSummaryRow,
  TournamentsRepository,
  TournamentAnySnapshot,
  UserRow,
  UsersRepository,
  IdentityTokenKind,
  IdentityTokenRow,
  NewIdentityToken,
  LoginStepUpIssue,
  LoginStepUpCheck,
  IdentityTokensRepository,
  WebAuthnCredentialRow,
  NewWebAuthnCredential,
  WebAuthnCredentialsRepository,
  WebAuthnLoginChallengeRow,
  NewWebAuthnLoginChallenge,
  WebAuthnLoginChallengesRepository,
} from '../repositories';
import { SEEK_TTL_MS, SPEEDS } from '../repositories';
import { deleteAccount } from './delete-account';
import { CURRENT_EVENT_VERSION } from '../event-store.js';
import { inheritDailyWindow, lockGameCreationPlayers, retryPlayerLockContention } from './event-store.js';
import { assertArenaMutation } from '../arena-mutation';
import { AdjudicationConflictError, ArenaFormatMismatchError, DuplicateUserError, VersionConflictError } from '../errors';

const SEEK_TTL_INTERVAL = `${Math.floor(SEEK_TTL_MS / 1000)} seconds`;

// --- row shapes as returned by pg ------------------------------------------


interface UserDbRow {
  id: string;
  handle: string;
  email: string | null;
  email_verified_at: Date | null;
  email_hash: Buffer | null;
  country: string | null;
  flags: Record<string, unknown>;
  created_at: Date;
}

interface SessionDbRow {
  id: string;
  user_id: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  rotated_from: string | null;
  last_seen_at: Date | null;
  last_ip: string | null;
  last_user_agent: string | null;
  created_ip: string | null;
  created_user_agent: string | null;
}

interface RatingDbRow {
  user_id: string;
  variant: string;
  speed: string;
  rating: number;
  rd: number;
  vol: number;
  updated_at: Date;
}

interface GameDbRow {
  id: string;
  variant: string;
  rated: boolean;
  speed: string;
  white_id: string | null;
  black_id: string | null;
  result: string | null;
  termination: string | null;
  ply_count: number;
  last_seq: number;
  started_at: Date;
  ended_at: Date | null;
}

interface SeekDbRow {
  recipient_id?: string | null;
  recipient_handle?: string | null;
  id: string;
  creator_id: string;
  creator_handle?: string | null;
  variant: string;
  time_control: TimeControl;
  rated: boolean;
  color: string;
  min_rating: number | null;
  max_rating: number | null;
  created_at: Date;
  game_id: string | null;
  accepted_at: Date | null;
}

interface TournamentDbRow {
  id: string;
  name: string;
  format: 'round_robin' | 'swiss' | 'arena';
  state: 'registration' | 'running' | 'finished';
  daily?:boolean;
  participant_count: number;
  snapshot: TournamentAnySnapshot;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function toUser(r: UserDbRow): UserRow {
  return {
    id: r.id,
    handle: r.handle,
    email: r.email,
    emailVerifiedAt: r.email_verified_at,
    emailHash: r.email_hash,
    country: r.country,
    flags: r.flags,
    createdAt: r.created_at,
  };
}

function toSession(r: SessionDbRow): SessionRow {
  return {
    id: r.id,
    userId: r.user_id,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    rotatedFrom: r.rotated_from,
    lastSeenAt: r.last_seen_at,
    lastIp: r.last_ip,
    lastUserAgent: r.last_user_agent,
    createdIp: r.created_ip,
    createdUserAgent: r.created_user_agent,
  };
}

function toRating(r: RatingDbRow): RatingRow {
  return {
    userId: r.user_id,
    variant: r.variant as Variant,
    speed: r.speed as Speed,
    rating: r.rating,
    rd: r.rd,
    vol: r.vol,
    updatedAt: r.updated_at,
  };
}

function toGame(r: GameDbRow): GameSummaryRow {
  return {
    id: r.id,
    variant: r.variant as Variant,
    rated: r.rated,
    speed: r.speed as Speed,
    whiteId: r.white_id,
    blackId: r.black_id,
    result: r.result as ResultString | null,
    termination: r.termination as Termination | null,
    plyCount: r.ply_count,
    lastSeq: r.last_seq,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}

/**
 * Converts a database seek row with optional joined user handle into a domain SeekRow.
 *
 * @param r - The raw database seek row
 * @returns Domain SeekRow with creatorHandle populated
 */
function toSeek(r: SeekDbRow): SeekRow {
  return {
    id: r.id,
    creatorId: r.creator_id,
    ...(r.recipient_id ? { recipientId: r.recipient_id, recipientHandle: r.recipient_handle ?? r.recipient_id } : {}),
    creatorHandle: r.creator_handle ?? null,
    variant: r.variant as Variant,
    timeControl: r.time_control,
    rated: r.rated,
    color: r.color as SeekColor,
    minRating: r.min_rating,
    maxRating: r.max_rating,
    createdAt: r.created_at,
    gameId: r.game_id,
    acceptedAt: r.accepted_at,
  };
}

const SESSION_COLS =
  'id, user_id, created_at, expires_at, revoked_at, rotated_from, last_seen_at, last_ip, last_user_agent, created_ip, created_user_agent';
const SEEK_COLS = 'id, recipient_id, creator_id, variant, time_control, rated, color, min_rating, max_rating, created_at, game_id, accepted_at';
const GAME_COLS =
  'id, variant, rated, speed, white_id, black_id, result, termination, ply_count, last_seq, started_at, ended_at';

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    (error as { code?: unknown }).code === '23505';
}

async function rollback(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Preserve the original failure.
  }
}

export class PgUsersRepository implements UsersRepository {
  constructor(private readonly pool: Pool) {}

  async dailyHistory(userId:string){
    const result=await this.pool.query<{day:number;onTime:boolean}>(
      'SELECT puzzle_day AS day, on_time AS "onTime" FROM daily_puzzles WHERE user_id=$1 ORDER BY puzzle_day DESC',[userId]);
    return result.rows;
  }

  async solveDaily(userId:string,day:number,onTime:boolean){
    await this.pool.query('INSERT INTO daily_puzzles(user_id,puzzle_day,on_time) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [userId,day,onTime]);
  }

  async readCollection(userId:string, kind:'stars'|'library'|'profile') {
    const result = await this.pool.query<{revision:number;items:unknown[]}>(
      'SELECT revision, items FROM player_collections WHERE user_id=$1 AND kind=$2', [userId,kind]);
    return result.rows[0] ?? {revision:0,items:[]};
  }

  async mergeLibrary(userId:string,revision:number,changes:unknown[],excluded:string[]):Promise<'saved'|'full'|'stale'>{
    if(!revision)return await this.saveCollection(userId,'library',revision,changes)?'saved':'stale';
    // Keep the existing JSON in PostgreSQL. Only the changed entries and the
    // names they replace cross the connection. Recheck revision on the write.
    const result=await this.pool.query<{status:'saved'|'full'|'stale'}>(
      `WITH current_library AS (
         SELECT items FROM player_collections
         WHERE user_id=$1 AND kind='library' AND revision=$2 FOR UPDATE
       ), remaining AS (
         SELECT DISTINCT ON (name) name, entry, ord
         FROM current_library c
         CROSS JOIN LATERAL jsonb_array_elements(c.items) WITH ORDINALITY AS e(entry,ord)
         CROSS JOIN LATERAL (SELECT btrim(entry->>'name') AS name) AS normalized
         WHERE NOT (name=ANY($4::text[]))
         ORDER BY name, ord
       ), merged AS (
         SELECT $3::jsonb || COALESCE(jsonb_agg(entry || jsonb_build_object('name',name) ORDER BY ord),'[]'::jsonb) AS items
         FROM remaining
       ), saved AS (
         UPDATE player_collections c SET items=m.items,revision=c.revision+1
         FROM merged m WHERE c.user_id=$1 AND c.kind='library' AND c.revision=$2
           AND jsonb_array_length(m.items)<=250 RETURNING c.revision
       )
       SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM current_library) THEN 'stale'
          WHEN EXISTS (SELECT 1 FROM saved) THEN 'saved'
          WHEN jsonb_array_length(items)>250 THEN 'full' ELSE 'stale' END AS status FROM merged`,
      [userId,revision,JSON.stringify(changes),excluded]);
    return result.rows[0]!.status;
  }

  async saveCollection(userId:string, kind:'stars'|'library'|'profile', revision:number, items:unknown[]) {
    const args = [userId,kind,JSON.stringify(items)];
    const result = revision === 0
      ? await this.pool.query(
        'INSERT INTO player_collections(user_id, kind, items, revision) VALUES($1,$2,$3,1) ON CONFLICT DO NOTHING', args)
      : await this.pool.query(
        'UPDATE player_collections SET items=$3, revision=revision+1 WHERE user_id=$1 AND kind=$2 AND revision=$4',
        [...args,revision]);
    return result.rowCount === 1;
  }

  async create(user: NewUser): Promise<UserRow> {
    const res = await this.pool.query<UserDbRow>(
      `INSERT INTO users (id, handle, email, email_hash, country)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, handle, email, email_verified_at, email_hash, country, flags, created_at`,
      [user.id, user.handle, user.email ?? null, user.emailHash ?? null, user.country ?? null],
    );
    return toUser(res.rows[0]!);
  }

  createWithPasswordAndRole(user: NewUser, secretHash: string, role: Role): Promise<UserRow> {
    return this.accountTransaction(async (client) => {
      const created = await this.insertUser(client, user);
      await this.grantFirstRole(client, user.id, role, secretHash);
      return created;
    });
  }

  createGuest(user: NewUser): Promise<UserRow> {
    return this.accountTransaction(async (client) => {
      const created = await this.insertUser(client, user);
      await this.grantFirstRole(client, user.id, 'guest');
      return created;
    });
  }

  upgradeGuest(user: NewUser, secretHash: string): Promise<UserRow | null> {
    return this.accountTransaction(async (client) => {
      // Taking the role away first settles two upgrades at once: the second one finds no guest.
      const guest = await client.query("DELETE FROM roles WHERE user_id = $1 AND role = 'guest'", [user.id]);
      if (guest.rowCount !== 1) return null;
      const updated = await client.query<UserDbRow>(
        `UPDATE users SET handle = $2, email = $3, email_hash = $4 WHERE id = $1
         RETURNING id, handle, email, email_verified_at, email_hash, country, flags, created_at`,
        [user.id, user.handle, user.email ?? null, user.emailHash ?? null],
      );
      await this.grantFirstRole(client, user.id, 'user', secretHash);
      return toUser(updated.rows[0]!);
    });
  }

  async findByGoogle(subject: string): Promise<UserRow | null> {
    const res = await this.pool.query<UserDbRow>(
      `SELECT u.id, u.handle, u.email, u.email_verified_at, u.email_hash, u.country, u.flags, u.created_at
         FROM google_accounts g JOIN users u ON u.id = g.user_id WHERE g.subject = $1`,
      [subject],
    );
    return res.rows[0] ? toUser(res.rows[0]) : null;
  }

  async linkGoogle(userId: string, subject: string): Promise<boolean> {
    const res = await this.pool.query(
      'INSERT INTO google_accounts (subject, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [subject, userId]);
    return res.rowCount === 1;
  }

  createWithGoogle(user: NewUser, subject: string, guestId: string | null, ownsEmail: boolean): Promise<UserRow> {
    return this.accountTransaction(async (client) => {
      // Someone who upgraded in another tab meanwhile is no guest any more: they get a new account, as with a password.
      const guest = guestId === null ? null
        : await client.query("DELETE FROM roles WHERE user_id = $1 AND role = 'guest'", [guestId]);
      const id = guestId !== null && guest?.rowCount === 1 ? guestId : user.id;
      const saved = await client.query<UserDbRow>(
        `INSERT INTO users (id, handle, email, email_hash, email_verified_at) VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END)
         ON CONFLICT (id) DO UPDATE SET handle = EXCLUDED.handle, email = EXCLUDED.email,
           email_hash = EXCLUDED.email_hash, email_verified_at = EXCLUDED.email_verified_at
         RETURNING id, handle, email, email_verified_at, email_hash, country, flags, created_at`,
        [id, user.handle, user.email ?? null, user.emailHash ?? null, ownsEmail],
      );
      await this.grantFirstRole(client, id, 'user');
      await client.query('INSERT INTO google_accounts (subject, user_id) VALUES ($1, $2)', [subject, id]);
      return toUser(saved.rows[0]!);
    });
  }

  deleteAccount(userId: string): Promise<AccountDeletion> {
    return retryPlayerLockContention(() => this.accountTransaction((client) => deleteAccount(client, userId)), 3000);
  }

  private async insertUser(client: PoolClient, user: NewUser): Promise<UserRow> {
    const created = await client.query<UserDbRow>(
      `INSERT INTO users (id, handle, email, email_hash, country)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, handle, email, email_verified_at, email_hash, country, flags, created_at`,
      [user.id, user.handle, user.email ?? null, user.emailHash ?? null, user.country ?? null],
    );
    return toUser(created.rows[0]!);
  }

  private async grantFirstRole(client: PoolClient, userId: string, role: Role, secretHash?: string): Promise<void> {
    if (secretHash !== undefined) {
      await client.query(
        `INSERT INTO credentials (user_id, kind, secret_hash)
         VALUES ($1, 'password', $2)`,
        [userId, secretHash],
      );
    }
    await client.query('INSERT INTO roles (user_id, role) VALUES ($1, $2)', [userId, role]);
  }

  /** Run `work` in one transaction, naming a taken id, handle or email {@link DuplicateUserError}. */
  private async accountTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await rollback(client);
      if (isUniqueViolation(error)) throw new DuplicateUserError();
      throw error;
    } finally {
      client.release();
    }
  }

  async findById(id: string): Promise<UserRow | null> {
    const res = await this.pool.query<UserDbRow>(
      'SELECT id, handle, email, email_verified_at, email_hash, country, flags, created_at FROM users WHERE id = $1',
      [id],
    );
    return res.rows[0] ? toUser(res.rows[0]) : null;
  }

  async findByIds(ids: readonly string[]): Promise<readonly UserRow[]> {
    // `= ANY($1::uuid[])` casts the whole array, so one malformed element fails the entire read
    // with SQLSTATE 22P02 — a single bad id in a batch would take out every other id sharing it.
    // An id that cannot name a row is dropped instead, which is the same answer `findById` gives.
    const canonical = ids.filter(isCanonicalUuid);
    if (canonical.length === 0) return [];
    const res = await this.pool.query<UserDbRow>(
      'SELECT id, handle, email, email_verified_at, email_hash, country, flags, created_at FROM users WHERE id = ANY($1::uuid[])',
      [canonical],
    );
    return res.rows.map(toUser);
  }

  async findByHandle(handle: string): Promise<UserRow | null> {
    const res = await this.pool.query<UserDbRow>(
      `SELECT id, handle, email, email_verified_at, email_hash, country, flags, created_at FROM users
        WHERE handle = $1 AND flags->>'deleted' IS DISTINCT FROM 'true'`,
      [handle],
    );
    return res.rows[0] ? toUser(res.rows[0]) : null;
  }

  async findByEmail(email: string): Promise<UserRow | null> {
    const res = await this.pool.query<UserDbRow>(
      'SELECT id, handle, email, email_verified_at, email_hash, country, flags, created_at FROM users WHERE email = $1',
      [email],
    );
    return res.rows[0] ? toUser(res.rows[0]) : null;
  }

  async markEmailVerified(userId: string, at: Date): Promise<void> {
    await this.pool.query(
      'UPDATE users SET email_verified_at = $2 WHERE id = $1',
      [userId, at],
    );
  }

  async setPassword(userId: string, secretHash: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO credentials (user_id, kind, secret_hash) VALUES ($1, 'password', $2)
       ON CONFLICT (user_id, kind) DO UPDATE SET secret_hash = EXCLUDED.secret_hash, updated_at = now()`,
      [userId, secretHash],
    );
  }

  async getPasswordHash(userId: string): Promise<string | null> {
    const res = await this.pool.query<{ secret_hash: string }>(
      "SELECT secret_hash FROM credentials WHERE user_id = $1 AND kind = 'password'",
      [userId],
    );
    return res.rows[0]?.secret_hash ?? null;
  }

  async addRole(userId: string, role: Role): Promise<void> {
    await this.pool.query(
      'INSERT INTO roles (user_id, role) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [userId, role],
    );
  }

  async rolesOf(userId: string): Promise<Role[]> {
    const res = await this.pool.query<{ role: string }>(
      'SELECT role FROM roles WHERE user_id = $1 ORDER BY role',
      [userId],
    );
    return res.rows.map((r) => r.role as Role);
  }
}

export class PgSessionsRepository implements SessionsRepository {
  constructor(private readonly pool: Pool) {}

  async create(session: NewSession): Promise<SessionRow> {
    const res = await this.pool.query<SessionDbRow>(
      `INSERT INTO sessions (id, user_id, refresh_hash, expires_at, rotated_from, created_ip, created_user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${SESSION_COLS}`,
      [
        session.id,
        session.userId,
        session.refreshHash,
        session.expiresAt,
        session.rotatedFrom ?? null,
        session.ip ?? null,
        session.userAgent ?? null,
      ],
    );
    return toSession(res.rows[0]!);
  }

  async findActiveById(id: string): Promise<SessionRow | null> {
    const res = await this.pool.query<SessionDbRow>(
      `SELECT ${SESSION_COLS} FROM sessions
       WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [id],
    );
    return res.rows[0] ? toSession(res.rows[0]) : null;
  }

  async findByRefreshHash(refreshHash: string): Promise<SessionRow | null> {
    const res = await this.pool.query<SessionDbRow>(
      `SELECT ${SESSION_COLS} FROM sessions WHERE refresh_hash = $1`,
      [refreshHash],
    );
    return res.rows[0] ? toSession(res.rows[0]) : null;
  }

  async rotate(
    refreshHash: string,
    replacement: NewSession,
    at: Date,
  ): Promise<SessionRotationResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query<{ user_id: string }>(
        'SELECT user_id FROM sessions WHERE refresh_hash = $1',
        [refreshHash],
      );
      if (!owner.rows[0]) {
        await client.query('COMMIT');
        return { status: 'missing' };
      }
      await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0::bigint))', [owner.rows[0].user_id]);
      const found = await client.query<SessionDbRow>(
        `SELECT ${SESSION_COLS} FROM sessions
         WHERE refresh_hash = $1 FOR UPDATE`,
        [refreshHash],
      );
      const row = found.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return { status: 'missing' };
      }
      const previous = toSession(row);
      if (previous.revokedAt !== null) {
        await client.query('COMMIT');
        return { status: 'revoked', previous };
      }
      if (previous.expiresAt.getTime() <= at.getTime()) {
        await client.query('COMMIT');
        return { status: 'expired', previous };
      }

      await client.query('UPDATE sessions SET revoked_at = $2 WHERE id = $1', [previous.id, at]);
      const inserted = await client.query<SessionDbRow>(
        `INSERT INTO sessions (id, user_id, refresh_hash, expires_at, rotated_from, created_ip, created_user_agent)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${SESSION_COLS}`,
        [
          replacement.id,
          replacement.userId,
          replacement.refreshHash,
          replacement.expiresAt,
          replacement.rotatedFrom ?? previous.id,
          replacement.ip ?? null,
          replacement.userAgent ?? null,
        ],
      );
      await client.query('COMMIT');
      return { status: 'rotated', previous, replacement: toSession(inserted.rows[0]!) };
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async touch(id: string, at: Date, ip?: string | null, userAgent?: string | null): Promise<void> {
    await this.pool.query(
      'UPDATE sessions SET last_seen_at = $2, last_ip = $3, last_user_agent = $4 WHERE id = $1',
      [id, at, ip ?? null, userAgent ?? null],
    );
  }

  async revoke(id: string, at: Date): Promise<boolean> {
    // `revoked_at IS NULL` makes the transition itself the lock: two concurrent revocations of the
    // same session both succeed, but exactly one of them reports having performed it.
    const res = await this.pool.query(
      'UPDATE sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL',
      [id, at],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async revokeChainForUser(userId: string, rootId: string, at: Date): Promise<number | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0::bigint))', [userId]);
      const result = await client.query<{ found: boolean; revoked: number }>(
        `WITH RECURSIVE chain(id) AS (
           SELECT id FROM sessions WHERE id = $2 AND user_id = $1
           UNION
           SELECT child.id
           FROM sessions child
           JOIN chain parent ON child.rotated_from = parent.id
           WHERE child.user_id = $1
         ), updated AS (
           UPDATE sessions
           SET revoked_at = $3
           WHERE id IN (SELECT id FROM chain) AND revoked_at IS NULL
           RETURNING id
         )
         SELECT
           EXISTS (SELECT 1 FROM chain) AS found,
           (SELECT COUNT(*)::int FROM updated) AS revoked`,
        [userId, rootId, at],
      );
      await client.query('COMMIT');
      const row = result.rows[0]!;
      return row.found ? row.revoked : null;
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async revokeAllForUser(userId: string, at: Date): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0::bigint))', [userId]);
      const res = await client.query(
        'UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL',
        [userId, at],
      );
      await client.query('COMMIT');
      return res.rowCount ?? 0;
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async listForUser(userId: string): Promise<SessionRow[]> {
    const res = await this.pool.query<SessionDbRow>(
      `SELECT ${SESSION_COLS} FROM sessions WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId],
    );
    return res.rows.map(toSession);
  }
}

const RATING_COLS = 'user_id, variant, speed, rating, rd, vol, updated_at';

export class PgRatingsRepository implements RatingsRepository {
  constructor(private readonly pool: Pool) {}

  /** Batch exact pool keys without one database round trip per lobby row. */
  async getMany(pools: readonly Pick<RatingRow, 'userId' | 'variant' | 'speed'>[]): Promise<RatingRow[]> {
    const keys = pools.filter((p) => isCanonicalUuid(p.userId));
    if (keys.length === 0) return [];
    const res = await this.pool.query<RatingDbRow>(
      `SELECT r.user_id, r.variant, r.speed, r.rating, r.rd, r.vol, r.updated_at
       FROM ratings r
       JOIN (SELECT DISTINCT * FROM unnest($1::uuid[], $2::text[], $3::text[])
         AS pools(user_id, variant, speed)) p
         ON r.user_id = p.user_id AND r.variant = p.variant AND r.speed = p.speed`,
      [keys.map((p) => p.userId), keys.map((p) => p.variant), keys.map((p) => p.speed)],
    );
    return res.rows.map(toRating);
  }

  async get(userId: string, variant: Variant, speed: Speed): Promise<RatingRow | null> {
    const res = await this.pool.query<RatingDbRow>(
      `SELECT ${RATING_COLS} FROM ratings WHERE user_id = $1 AND variant = $2 AND speed = $3`,
      [userId, variant, speed],
    );
    return res.rows[0] ? toRating(res.rows[0]) : null;
  }

  async listForUser(userId: string): Promise<RatingRow[]> {
    const res = await this.pool.query<RatingDbRow>(
      `SELECT ${RATING_COLS} FROM ratings WHERE user_id = $1
       ORDER BY variant, array_position($2::text[], speed)`,
      [userId, SPEEDS],
    );
    return res.rows.map(toRating);
  }

  async leaderboard(variant: Variant, speed: Speed, limit: number): Promise<RatingRow[]> {
    const res = await this.pool.query<RatingDbRow>(
      `SELECT ${RATING_COLS} FROM ratings
       WHERE variant = $1 AND speed = $2 ORDER BY rating DESC, user_id LIMIT $3`,
      [variant, speed, limit],
    );
    return res.rows.map(toRating);
  }

  async ratedGames(userId: string, variant: Variant, speed: Speed, limit: number): Promise<RatedGameRow[]> {
    const side = (own: 'white' | 'black', other: 'white' | 'black', score: string): string =>
      `(SELECT game_id, position, ${own === 'white'} AS white, ${score} AS score, ${own}_rating_after AS rating,
              ${other}_id AS opponent_id, ${other}_rating_before AS opponent_rating
       FROM rating_applications WHERE ${own}_id = $1 AND variant = $2 AND speed = $3
       ORDER BY position DESC LIMIT $4)`;
    const { rows } = await this.pool.query<RatedGameRow>(
      `SELECT a.game_id AS "gameId", g.ended_at AS at, a.white, a.score, a.rating,
              a.opponent_id AS "opponentId", a.opponent_rating AS "opponentRating", g.termination
       FROM (${side('white', 'black', 'white_score')} UNION ALL ${side('black', 'white', '1 - white_score')}) a
       JOIN games g ON g.id = a.game_id
       WHERE g.ended_at IS NOT NULL
       ORDER BY a.position DESC LIMIT $4`,
      [userId, variant, speed, limit],
    );
    return rows.reverse();
  }

  async ratingsBefore(gameIds: readonly string[]): Promise<ReadonlyMap<string, SeatRatings>> {
    if (!gameIds.length) return new Map();
    const { rows } = await this.pool.query<SeatRatings & { id: string }>(
      'SELECT game_id AS id, white_rating_before AS white, black_rating_before AS black FROM rating_applications WHERE game_id = ANY($1::uuid[])',
      [gameIds],
    );
    return new Map(rows.map(({ id, white, black }) => [id, { white, black }]));
  }
}

export class PgGamesRepository implements GamesRepository {
  constructor(private readonly pool: Pool) {}

  async findById(id: string): Promise<GameSummaryRow | null> {
    // PostgreSQL throws 22P02 when a text path parameter is compared with a
    // UUID column. Treat a malformed public id exactly like an unknown game so
    // GET /v1/games/:id returns the documented 404 instead of leaking a 500.
    if (!isCanonicalUuid(id)) return null;
    const res = await this.pool.query<GameDbRow>(
      `SELECT ${GAME_COLS} FROM games WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? toGame(res.rows[0]) : null;
  }

  async league(start:Date,end:Date){
    const {rows}=await this.pool.query<{player:string;wins:number;draws:number;games:number}>(
      `SELECT side.player, count(*) FILTER (WHERE result=side.win)::int AS wins,
              count(*) FILTER (WHERE result='1/2-1/2')::int AS draws,count(*)::int AS games
       FROM games CROSS JOIN LATERAL (VALUES (white_id,'1-0'),(black_id,'0-1')) AS side(player,win)
       WHERE rated AND white_id<>black_id AND result IN ('1-0','0-1','1/2-1/2')
         AND ended_at >= $1 AND ended_at < $2
       GROUP BY side.player
       ORDER BY sum(CASE WHEN result=side.win THEN 3 WHEN result='1/2-1/2' THEN 1 ELSE 0 END) DESC,
                wins DESC,side.player LIMIT 50`,[start,end]);
    return rows;
  }

  async recordForUser(userId: string, opponentId?: string) {
    const res = await this.pool.query<{wins:string;draws:string;losses:string}>(
      `SELECT
         count(*) FILTER (WHERE (white_id=$1 AND result='1-0') OR (black_id=$1 AND result='0-1')) AS wins,
         count(*) FILTER (WHERE result='1/2-1/2') AS draws,
         count(*) FILTER (WHERE (white_id=$1 AND result='0-1') OR (black_id=$1 AND result='1-0')) AS losses
       FROM games WHERE (white_id=$1 AND ($2::uuid IS NULL OR black_id=$2))
                      OR (black_id=$1 AND ($2::uuid IS NULL OR white_id=$2))`,
      [userId, opponentId ?? null],
    );
    const row = res.rows[0]!;
    return {wins:Number(row.wins),draws:Number(row.draws),losses:Number(row.losses)};
  }

  async recentForUser(userId: string, limit: number, before?: string, opponentId?: string): Promise<GameSummaryRow[]> {
    const res = await this.pool.query<GameDbRow>(
      `SELECT ${GAME_COLS} FROM games
       WHERE ((white_id=$1 AND ($4::uuid IS NULL OR black_id=$4))
           OR (black_id=$1 AND ($4::uuid IS NULL OR white_id=$4)))
         AND ($3::uuid IS NULL OR (started_at, id) < (
           SELECT started_at, id FROM games WHERE id = $3 AND (white_id = $1 OR black_id = $1)
         ))
       ORDER BY started_at DESC, id DESC LIMIT $2`,
      [userId, limit, before ?? null, opponentId ?? null],
    );
    return res.rows.map(toGame);
  }

  async live({ speed, playerId }: { readonly speed?: Speed; readonly playerId?: string }, now: Date, limit: number): Promise<GameSummaryRow[]> {
    const { rows } = await this.pool.query<GameDbRow>(
      `SELECT ${GAME_COLS.replaceAll(/\w+/g, 'g.$&')}
       FROM flag_deadlines d JOIN games g ON g.id = d.game_id
       LEFT JOIN ratings w ON w.user_id = g.white_id AND w.variant = g.variant AND w.speed = g.speed
       LEFT JOIN ratings b ON b.user_id = g.black_id AND b.variant = g.variant AND b.speed = g.speed
       WHERE d.due_ms > $1 AND g.result IS NULL AND ($2::uuid IS NULL OR $2 IN (g.white_id, g.black_id))
         AND CASE WHEN $3::text IS NULL THEN g.speed <> 'correspondence' ELSE g.speed = $3 END
       ORDER BY g.rated DESC, coalesce(w.rating, 0) + coalesce(b.rating, 0) DESC, g.id LIMIT $4`,
      [now.getTime(), playerId ?? null, speed ?? null, limit]);
    return rows.map(toGame);
  }

  async latestFinished(speed: Speed | undefined, limit: number): Promise<GameSummaryRow[]> {
    // Speed by speed, so that one index answers for each of them and for all together.
    const { rows } = await this.pool.query<GameDbRow>(
      `SELECT g.* FROM unnest($1::text[]) s(speed) CROSS JOIN LATERAL (
         SELECT ${GAME_COLS} FROM games WHERE speed = s.speed AND result <> '*' AND ply_count >= 10 ORDER BY ended_at DESC, id DESC LIMIT $2
       ) g ORDER BY g.ended_at DESC, g.id DESC LIMIT $2`, [speed ? [speed] : SPEEDS, limit]);
    return rows.map(toGame);
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Return whether a repository identifier is a canonical hyphenated UUID. */
export function isCanonicalUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * PostgreSQL implementation of SeeksRepository.
 * Performs database-level joins to include creator handles in seek rows.
 */
export class PgSeeksRepository implements SeeksRepository {
  /** Bind seek reads and writes to a pool whose database clock is the lifecycle authority. */
  constructor(private readonly pool: Pool) {}

  /**
   * Inserts a new seek row and returns it with the creator's handle joined from users.
   *
   * @param seek - Parameters for the new seek
   * @returns The newly created SeekRow
   */
  async create(seek: NewSeek): Promise<SeekRow> {
    const res = await this.pool.query<SeekDbRow>(
      `WITH inserted AS (
         INSERT INTO ${seek.recipientId ? 'direct_seeks' : 'seeks'} (id, recipient_id, creator_id, variant, time_control, rated, color, min_rating, max_rating)
         VALUES ($1, $9, $2, $3, $4::jsonb, $5, $6, $7, $8)
         RETURNING id, recipient_id, creator_id, variant, time_control, rated, color, min_rating, max_rating, created_at, game_id, accepted_at
       )
       SELECT i.id, i.recipient_id, (SELECT handle FROM users WHERE id = i.recipient_id) AS recipient_handle, i.creator_id, u.handle AS creator_handle, i.variant, i.time_control, i.rated, i.color, i.min_rating, i.max_rating, i.created_at, i.game_id, i.accepted_at
       FROM inserted i
       LEFT JOIN users u ON u.id = i.creator_id`,
      [
        seek.id,
        seek.creatorId,
        seek.variant,
        JSON.stringify(seek.timeControl),
        seek.rated,
        seek.color ?? 'random',
        seek.minRating ?? null,
        seek.maxRating ?? null,
        seek.recipientId ?? null,
      ],
    );
    return toSeek(res.rows[0]!);
  }

  /**
   * Finds a seek by id, joining creator handle. Malformed public IDs are treated
   * as missing so PostgreSQL UUID parsing errors do not escape through API routes.
   *
   * @param id - The seek ID
   * @returns The SeekRow if found, or null
   */
  async findById(id: string): Promise<SeekRow | null> {
    if (!isCanonicalUuid(id)) return null;
    const res = await this.pool.query<SeekDbRow>(
      `SELECT s.id, s.recipient_id, (SELECT handle FROM users WHERE id = s.recipient_id) AS recipient_handle, s.creator_id, u.handle AS creator_handle, s.variant, s.time_control, s.rated, s.color, s.min_rating, s.max_rating, s.created_at, s.game_id, s.accepted_at
       FROM (SELECT ${SEEK_COLS} FROM seeks UNION ALL SELECT ${SEEK_COLS} FROM direct_seeks) s
       LEFT JOIN users u ON u.id = s.creator_id
       WHERE s.id = $1`,
      [id],
    );
    return res.rows[0] ? toSeek(res.rows[0]) : null;
  }

  /**
   * Lists unaccepted seeks within TTL and optionally the requesting creator's latest match receipt.
   * Joins creator handles directly in SQL.
   * Committed terminal events suppress receipts even when the games projection is behind.
   *
   * @param limit - Maximum number of open seeks to return
   * @param creatorId - Optional user ID of the requesting player
   * @returns List of open SeekRow entities
   */
  async listOpen(limit: number, creatorId?: string): Promise<SeekRow[]> {
    const cid = creatorId ?? '00000000-0000-0000-0000-000000000000';
    const res = await this.pool.query<SeekDbRow>(
      `SELECT id, recipient_id, recipient_handle, creator_id, creator_handle, variant, time_control, rated, color, min_rating, max_rating, created_at, game_id, accepted_at
       FROM (
         (
           SELECT 0 AS result_kind, s.id, s.recipient_id, (SELECT handle FROM users WHERE id = s.recipient_id) AS recipient_handle, s.creator_id, u.handle AS creator_handle, s.variant, s.time_control, s.rated, s.color, s.min_rating, s.max_rating, s.created_at, s.game_id, s.accepted_at
           FROM (SELECT ${SEEK_COLS} FROM seeks UNION ALL SELECT ${SEEK_COLS} FROM direct_seeks) s
           LEFT JOIN users u ON u.id = s.creator_id
           LEFT JOIN games g ON g.id = s.game_id
           WHERE s.creator_id = $2 AND s.game_id IS NOT NULL AND s.accepted_at > NOW() - interval '5 minutes' AND (g.id IS NULL OR g.ended_at IS NULL)
             AND NOT EXISTS (
               SELECT 1 FROM game_events e WHERE e.game_id = s.game_id AND e.type = 'GameEnded'
             )
           ORDER BY s.accepted_at DESC, s.created_at DESC, s.id DESC
           LIMIT 1
         )
         UNION ALL
         (
           SELECT 1 AS result_kind, s.id, s.recipient_id, (SELECT handle FROM users WHERE id = s.recipient_id) AS recipient_handle, s.creator_id, u.handle AS creator_handle, s.variant, s.time_control, s.rated, s.color, s.min_rating, s.max_rating, s.created_at, s.game_id, s.accepted_at
           FROM (SELECT ${SEEK_COLS} FROM seeks UNION ALL SELECT ${SEEK_COLS} FROM direct_seeks) s
           LEFT JOIN users u ON u.id = s.creator_id
           WHERE s.game_id IS NULL AND (s.recipient_id IS NULL OR s.creator_id = $2 OR s.recipient_id = $2) AND s.created_at > NOW() - $3::interval
           ORDER BY (s.recipient_id IS NOT NULL) DESC, s.created_at ASC, s.id ASC
           LIMIT $1
         )
       ) AS ordered_seeks
       ORDER BY result_kind ASC, (recipient_id IS NOT NULL) DESC, created_at ASC, id ASC`,
      [limit, cid, SEEK_TTL_INTERVAL],
    );
    return res.rows.map(toSeek);
  }

  /**
   * Removes an open seek by id.
   *
   * @param id - The seek ID
   * @returns True if deleted, false if missing or already accepted
   */
  async remove(id: string): Promise<boolean> {
    const res = await this.pool.query(
      `WITH direct AS (DELETE FROM direct_seeks WHERE id = $1 AND game_id IS NULL RETURNING id),
            public_seek AS (DELETE FROM seeks WHERE id = $1 AND game_id IS NULL RETURNING id)
       SELECT id FROM direct UNION ALL SELECT id FROM public_seek`,
      [id],
    );
    return res.rowCount === 1;
  }

  /**
   * Purges expired open seeks past SEEK_TTL_INTERVAL and old accepted receipts.
   *
   * @param _at - Accepted for repository parity; PostgreSQL uses its own clock consistently
   */
  async cleanup(_at: Date): Promise<void> {
    await this.pool.query(
      `WITH expired AS (
         DELETE FROM direct_seeks
         WHERE (game_id IS NOT NULL AND accepted_at <= NOW() - interval '5 minutes')
            OR (game_id IS NULL AND created_at <= NOW() - $1::interval)
       )
       DELETE FROM seeks
       WHERE (game_id IS NOT NULL AND accepted_at <= NOW() - interval '5 minutes')
          OR (game_id IS NULL AND created_at <= NOW() - $1::interval)`,
      [SEEK_TTL_INTERVAL],
    );
  }
}

/**
 * PostgreSQL transaction coordinator for atomically accepting seeks.
 */
function partitionCreationEvents(events: readonly GameEvent[]): {
  readonly preEvents: readonly GameEvent[];
  readonly started?: AdjudicationStartedEvent;
} {
  const startedEvents = events.filter(
    (e): e is AdjudicationStartedEvent => e.type === 'AdjudicationStarted',
  );
  if (startedEvents.length === 0) {
    return { preEvents: events };
  }
  if (startedEvents.length > 1) {
    throw new AdjudicationConflictError('Multiple AdjudicationStarted events in creation batch');
  }
  const started = startedEvents[0]!;
  if (events[events.length - 1] !== started) {
    throw new AdjudicationConflictError('AdjudicationStarted must be terminal in creation batch');
  }
  const preEvents = events.slice(0, events.length - 1);
  if (preEvents.length === 0) {
    throw new AdjudicationConflictError('Creation events missing pre-Started prefix');
  }
  return { preEvents, started };
}

export class PgSeekAcceptor implements SeekAcceptor {
  /** Bind atomic seek claims and game creation to transactions from the supplied pool. */
  constructor(private readonly pool: Pool) {}

  /**
   * Atomically claims a seek, creates game rows, and records initial game events.
   *
   * @param seekId - ID of seek being accepted
   * @param gameId - ID of the new game
   * @param events - Initial events to append
   * @param gameStart - Metadata for game creation
   * @returns The updated SeekRow with creator handle, or null if seek not available
   */
  async accept(seekId: string, gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<SeekRow | null> {
    return retryPlayerLockContention(() => this.acceptOnce(seekId, gameId, events, gameStart));
  }

  /** Claim and create in one transaction so a player-lock retry cannot leave a partial game. */
  private async acceptOnce(seekId: string, gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<SeekRow | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [pair] } = await client.query<{ creator_id: string; recipient_id: string }>(
        'SELECT creator_id, recipient_id FROM direct_seeks WHERE id = $1 AND game_id IS NULL', [seekId],
      );
      if (pair) {
        const { creator_id: from, recipient_id: to } = pair;
        const { whiteId, blackId } = gameStart;
        if (!((whiteId === from && blackId === to) || (blackId === from && whiteId === to))) {
          await client.query('ROLLBACK');
          return null;
        }
        await lockPlayerPair(client, from, to);
        const blocked = await client.query(
          `SELECT 1 FROM social_blocks WHERE (blocker_id = $1 AND blocked_id = $2)
             OR (blocker_id = $2 AND blocked_id = $1)`, [from, to],
        );
        if (blocked.rowCount) {
          await client.query('ROLLBACK');
          return null;
        }
      }
      const seekRes = await client.query<SeekDbRow>(
        `WITH updated AS (
           UPDATE ${pair ? 'direct_seeks' : 'seeks'} SET game_id = $1, accepted_at = NOW()
           WHERE id = $2 AND game_id IS NULL AND created_at > NOW() - $3::interval
           RETURNING id, recipient_id, creator_id, variant, time_control, rated, color, min_rating, max_rating, created_at, game_id, accepted_at
         )
         SELECT u_seek.id, u_seek.recipient_id, (SELECT handle FROM users WHERE id = u_seek.recipient_id) AS recipient_handle, u_seek.creator_id, u.handle AS creator_handle, u_seek.variant, u_seek.time_control, u_seek.rated, u_seek.color, u_seek.min_rating, u_seek.max_rating, u_seek.created_at, u_seek.game_id, u_seek.accepted_at
         FROM updated u_seek
         LEFT JOIN users u ON u.id = u_seek.creator_id`,
        [gameId, seekId, SEEK_TTL_INTERVAL],
      );
      if (seekRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return null;
      }

      await lockGameCreationPlayers(client, events);
      // Whoever accepted may have deleted their account while this waited for the lock.
      const gone = await client.query("SELECT 1 FROM users WHERE id IN ($1, $2) AND flags->>'deleted' = 'true'", [gameStart.whiteId, gameStart.blackId]);
      if (gone.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      if(gameStart.inheritVacation){
        events=await inheritDailyWindow(client,events,gameStart.whiteId!,gameStart.blackId!,gameStart.startedAt.getTime());
      }
      // Only a creation that carries an adjudication takes the adjudication fence; the legacy path
      // keeps its exact statements, errors and return values.
      const { preEvents, started } = partitionCreationEvents(events);
      if (started) await acquireGameLockAndCheckIsolation(client, gameId);

      let seq = -1;
      for (const event of preEvents) {
        seq += 1;
        await client.query(
          `INSERT INTO game_events (game_id, seq, type, event_version, payload) VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [gameId, seq, event.type, CURRENT_EVENT_VERSION, JSON.stringify(event)],
        );
      }

      if (started) {
        await composeCreationAdjudication(client, gameId, started, preEvents);
      }

      await client.query(
        `INSERT INTO games (id, variant, rated, speed, white_id, black_id, started_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [gameId, gameStart.variant, gameStart.rated, gameStart.speed, gameStart.whiteId, gameStart.blackId, gameStart.startedAt],
      );

      await client.query('COMMIT');
      return toSeek(seekRes.rows[0]!);
    } catch (err) {
      await rollback(client);
      throw err;
    } finally {
      client.release();
    }
  }
}

export class PgGameStarter implements GameStarter {
  /** Bind game creation and its player locks to the supplied query pool. */
  constructor(private readonly pool: Pool) {}

  /** Retry a whole game-start transaction when a response-delivery lock is held. */
  async start(gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<boolean> {
    return retryPlayerLockContention(() => this.startOnce(gameId, events, gameStart));
  }

  /** Persist initial events and the game projection atomically. */
  private async startOnce(gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      await lockGameCreationPlayers(client, events);
      // Only a creation that carries an adjudication takes the adjudication fence; the legacy path
      // keeps its exact statements, errors and return values.
      const { preEvents, started } = partitionCreationEvents(events);
      if (started) await acquireGameLockAndCheckIsolation(client, gameId);

      let seq = -1;
      for (const event of preEvents) {
        seq += 1;
        await client.query(
          `INSERT INTO game_events (game_id, seq, type, event_version, payload) VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [gameId, seq, event.type, CURRENT_EVENT_VERSION, JSON.stringify(event)],
        );
      }

      if (started) {
        await composeCreationAdjudication(client, gameId, started, preEvents);
      }

      await client.query(
        `INSERT INTO games (id, variant, rated, speed, white_id, black_id, started_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [gameId, gameStart.variant, gameStart.rated, gameStart.speed, gameStart.whiteId, gameStart.blackId, gameStart.startedAt],
      );

      await client.query('COMMIT');
      return true;
    } catch (err) {
      await rollback(client);
      if (isUniqueViolation(err)) {
        return false;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}


export class PgTournamentsRepository implements TournamentsRepository {
  constructor(private readonly pool: Pool) {}

  private arenaSnapshot(row: TournamentDbRow, id: string): ArenaSnapshot {
    if (row.format !== 'arena') throw new ArenaFormatMismatchError();
    if (!row.snapshot?.config || row.snapshot.config.format !== 'arena' ||
        row.snapshot.config.id !== id || row.snapshot.state !== row.state) {
      throw new Error('Invalid persisted Arena structure; operator repair required');
    }
    return row.snapshot as ArenaSnapshot;
  }

  private arenaTime(ms: string | null | undefined): number {
    if (ms == null) throw new Error('Arena database time is unavailable');
    const nowMs = Number(ms);
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('Arena database time is not an exact millisecond');
    return nowMs;
  }

  async readArena(id: string, _simulationClock?: () => number, signal?: AbortSignal): Promise<{ snapshot: ArenaSnapshot; nowMs: number } | null> {
    const result = await abortableQuery<TournamentDbRow & { ms: string | null }>(this.pool, signal,
      `SELECT snapshot, version, state, format,
         floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms
       FROM tournaments WHERE id = $1`, [id]);
    const row = result.rows[0];
    return row ? { snapshot: this.arenaSnapshot(row, id), nowMs: this.arenaTime(row.ms) } : null;
  }

  async mutateArena(id: string, apply: (snapshot: ArenaSnapshot, nowMs: number) => ArenaSnapshot,
    _simulationClock?: () => number, signal?: AbortSignal): Promise<ArenaSnapshot | null> {
    const borrowed = await borrowClient(this.pool, signal);
    const { client } = borrowed;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      const locked = await client.query<TournamentDbRow>('SELECT snapshot, version, state, format FROM tournaments WHERE id = $1 FOR UPDATE', [id]);
      const row = locked.rows[0];
      if (!row) { await client.query('COMMIT'); return null; }
      const before = this.arenaSnapshot(row, id);
      // clock_timestamp(), unlike transaction_timestamp(), advances while waiting for a lock.
      const time = await client.query<{ ms: string | null }>('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms');
      const nowMs = this.arenaTime(time.rows[0]?.ms);
      const snapshot = apply(structuredClone(before), nowMs);
      assertArenaMutation(before, snapshot, nowMs);
      if (!isDeepStrictEqual(snapshot, before)) {
        signal?.throwIfAborted();
        const newPairing = snapshot.pairingSequence > before.pairingSequence;
        const deadline = snapshot.startedAtMs === undefined ? null : snapshot.startedAtMs + snapshot.config.durationMs;
        // Authorization linearizes at this write, never at an earlier process-side read.
        const written = await client.query(
          `UPDATE tournaments SET snapshot = $2::jsonb, state = $3, participant_count = $4,
             version = version + 1, updated_at = clock_timestamp()
           WHERE id = $1 AND version = $5
             AND (NOT $6::boolean OR floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint < $7::bigint)`,
          [id, JSON.stringify(snapshot), snapshot.state, snapshot.participants.length, row.version, newPairing, deadline]);
        if (written.rowCount !== 1) throw new VersionConflictError(id, row.version);
      }
      signal?.throwIfAborted();
      await client.query('COMMIT');
      return snapshot;
    } catch (error) { if (!signal?.aborted) await rollback(client); throw error; }
    finally { borrowed.release(); }
  }

  async arenaWorkCeiling(signal?: AbortSignal): Promise<string | null> {
    const result = await abortableQuery<{ ceiling: string }>(this.pool, signal,
      'SELECT work_sequence::text AS ceiling FROM arena_deadlines ORDER BY work_sequence DESC LIMIT 1');
    return result.rows[0]?.ceiling ?? null;
  }

  async listArenaWorkAfter(afterId: string | null, limit: number, signal?: AbortSignal, throughSequence?: string | null): Promise<string[]> {
    const result = await abortableQuery<{ tournament_id: string }>(this.pool, signal,
      `SELECT tournament_id FROM (
         (SELECT tournament_id FROM arena_deadlines WHERE (invalid OR pending_launch)
           AND ($1::text IS NULL OR tournament_id > $1)
           AND ($3::bigint IS NULL OR work_sequence <= $3)
           ORDER BY tournament_id LIMIT $2)
         UNION
         (SELECT tournament_id FROM arena_deadlines
           WHERE NOT invalid AND deadline_ms <= floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint
           AND ($1::text IS NULL OR tournament_id > $1)
           AND ($3::bigint IS NULL OR work_sequence <= $3)
           ORDER BY tournament_id LIMIT $2)
       ) AS work
       ORDER BY tournament_id LIMIT $2`, [afterId, limit, throughSequence ?? null]);
    return result.rows.map(row => row.tournament_id);
  }

  async save(snapshot: TournamentAnySnapshot, expectedVersion: number): Promise<void> {
    if (expectedVersion === 0) {
      try {
        await this.pool.query(
          `INSERT INTO tournaments (id, name, format, state, participant_count, snapshot, version)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 1)`,
          [
            snapshot.config.id,
            snapshot.config.name,
            snapshot.config.format,
            snapshot.state,
            snapshot.participants.length,
            JSON.stringify(snapshot),
          ]
        );
      } catch (err: any) {
        if (isUniqueViolation(err)) {
          throw new VersionConflictError(snapshot.config.id, expectedVersion);
        }
        throw err;
      }
    } else {
      const res = await this.pool.query(
        `UPDATE tournaments SET
           name = $2,
           format = $3,
           state = $4,
           participant_count = $5,
           snapshot = $6::jsonb,
           version = version + 1,
           updated_at = now()
         WHERE id = $1 AND version = $7`,
        [
          snapshot.config.id,
          snapshot.config.name,
          snapshot.config.format,
          snapshot.state,
          snapshot.participants.length,
          JSON.stringify(snapshot),
          expectedVersion,
        ]
      );
      if (res.rowCount === 0) {
        throw new VersionConflictError(snapshot.config.id, expectedVersion);
      }
    }
  }

  async findById(id: string, signal?: AbortSignal): Promise<{ snapshot: TournamentAnySnapshot; version: number } | null> {
    const res = await abortableQuery<TournamentDbRow>(this.pool, signal,
      'SELECT snapshot, version FROM tournaments WHERE id = $1',
      [id]
    );
    return res.rows[0]
      ? { snapshot: res.rows[0].snapshot as TournamentAnySnapshot, version: res.rows[0].version }
      : null;
  }

  async list(limit: number): Promise<TournamentSummaryRow[]> {
    const res = await this.pool.query<TournamentDbRow>(
      `SELECT id, name, format, state, participant_count, snapshot->'config'->'timeControl'->>'kind'='daily' AS daily
       FROM tournaments ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return res.rows.map(r => ({
      id: r.id,
      name: r.name,
      format: r.format,
      state: r.state,
      ...(r.daily?{daily:true}:{}),
      participantCount: r.participant_count,
    }));
  }

  async listRecoverableIdsAfter(afterId: string | null, limit: number): Promise<string[]> {
    const res = await this.pool.query<{ id: string }>(
      `SELECT id FROM tournaments
       WHERE (state = 'running' OR (state = 'finished' AND
         (snapshot ? 'withdrawalForfeits' OR snapshot ? 'unconfirmedResults')))
         AND ($1::text IS NULL OR id > $1)
       ORDER BY id LIMIT $2`,
      [afterId, limit],
    );
    return res.rows.map((row) => row.id);
  }
}

export class PgIdentityTokensRepository implements IdentityTokensRepository {
  constructor(private readonly pool: Pool) {}

  async create(token: NewIdentityToken): Promise<IdentityTokenRow> {
    const res = await this.pool.query<{
      token_hash: string;
      user_id: string;
      kind: string;
      created_at: Date;
      expires_at: Date;
      used_at: Date | null;
    }>(
      `INSERT INTO identity_tokens (token_hash, user_id, kind, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING token_hash, user_id, kind, created_at, expires_at, used_at`,
      [token.tokenHash, token.userId, token.kind, token.expiresAt],
    );
    const r = res.rows[0]!;
    return {
      tokenHash: r.token_hash,
      userId: r.user_id,
      kind: r.kind as IdentityTokenKind,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      usedAt: r.used_at,
    };
  }

  async replaceActive(token: NewIdentityToken, at: Date): Promise<IdentityTokenRow> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The user row is a stable lock even when there are no earlier token rows. It serializes two
      // concurrent resend requests so the later request supersedes the earlier token rather than
      // leaving both usable.
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [token.userId]);
      await client.query(
        `UPDATE identity_tokens
         SET used_at = $3
         WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`,
        [token.userId, token.kind, at],
      );
      const res = await client.query<{
        token_hash: string;
        user_id: string;
        kind: string;
        created_at: Date;
        expires_at: Date;
        used_at: Date | null;
      }>(
        `INSERT INTO identity_tokens (token_hash, user_id, kind, expires_at)
         VALUES ($1, $2, $3, $4)
         RETURNING token_hash, user_id, kind, created_at, expires_at, used_at`,
        [token.tokenHash, token.userId, token.kind, token.expiresAt],
      );
      await client.query('COMMIT');
      const row = res.rows[0]!;
      return {
        tokenHash: row.token_hash,
        userId: row.user_id,
        kind: row.kind as IdentityTokenKind,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        usedAt: row.used_at,
      };
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async issuePasswordReset(token: Omit<NewIdentityToken, 'kind'>, at: Date): Promise<boolean> {
    const liveSql = `SELECT 1 FROM identity_tokens
      WHERE user_id = $1 AND kind = 'password_reset' AND used_at IS NULL AND expires_at > $2
      LIMIT 1`;
    // An existing link is the common path. Avoid queuing a user-row lock for each repeat request.
    // A miss is only provisional: recheck after locking before inserting.
    const beforeLock = await this.pool.query(liveSql, [token.userId, at]);
    if ((beforeLock.rowCount ?? 0) > 0) return false;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The user row is stable even when no token exists. All replicas serialize issuance here.
      const owner = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [token.userId]);
      if (!owner.rows[0]) {
        await client.query('COMMIT');
        return false;
      }
      const live = await client.query(liveSql, [token.userId, at]);
      if ((live.rowCount ?? 0) > 0) {
        await client.query('COMMIT');
        return false;
      }
      await client.query(
        `INSERT INTO identity_tokens (token_hash, user_id, kind, expires_at, created_at)
         VALUES ($1, $2, 'password_reset', $3, $4)`,
        [token.tokenHash, token.userId, token.expiresAt, at],
      );
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async discardPasswordReset(tokenHash: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM identity_tokens
       WHERE token_hash = $1 AND kind = 'password_reset' AND used_at IS NULL`,
      [tokenHash],
    );
  }

  async replaceActiveEmailVerification(
    token: Omit<NewIdentityToken, 'kind'>,
    at: Date,
    reissueCutoff?: Date,
  ): Promise<IdentityTokenRow | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const user = await client.query<{ email_verified_at: Date | null }>(
        'SELECT email_verified_at FROM users WHERE id = $1 FOR UPDATE',
        [token.userId],
      );
      if (!user.rows[0] || user.rows[0].email_verified_at !== null) {
        await client.query('COMMIT');
        return null;
      }
      if (reissueCutoff) {
        // Under the user row lock, so two racing triggers cannot both see no recent token.
        const recent = await client.query(
          `SELECT 1 FROM identity_tokens
            WHERE user_id = $1 AND kind = 'email_verify' AND used_at IS NULL
              AND expires_at > $2 AND created_at > $3
            LIMIT 1`,
          [token.userId, at, reissueCutoff],
        );
        if ((recent.rowCount ?? 0) > 0) {
          await client.query('COMMIT');
          return null;
        }
      }
      // A cooldown-limited re-send adds a link and keeps the earlier ones valid: superseding them
      // would let anyone who knows the handle invalidate the owner's link on demand.
      if (!reissueCutoff) {
        await client.query(
          `UPDATE identity_tokens
           SET used_at = $2
           WHERE user_id = $1 AND kind = 'email_verify' AND used_at IS NULL`,
          [token.userId, at],
        );
      }
      const res = await client.query<{
        token_hash: string;
        user_id: string;
        kind: string;
        created_at: Date;
        expires_at: Date;
        used_at: Date | null;
      }>(
        `INSERT INTO identity_tokens (token_hash, user_id, kind, expires_at, created_at)
         VALUES ($1, $2, 'email_verify', $3, $4)
         RETURNING token_hash, user_id, kind, created_at, expires_at, used_at`,
        [token.tokenHash, token.userId, token.expiresAt, at],
      );
      await client.query('COMMIT');
      const row = res.rows[0]!;
      return {
        tokenHash: row.token_hash,
        userId: row.user_id,
        kind: row.kind as IdentityTokenKind,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        usedAt: row.used_at,
      };
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async consume(
    tokenHash: string,
    kind: IdentityTokenKind,
    at: Date,
  ): Promise<IdentityTokenRow | null> {
    const res = await this.pool.query<{
      token_hash: string;
      user_id: string;
      kind: string;
      created_at: Date;
      expires_at: Date;
      used_at: Date | null;
    }>(
      `UPDATE identity_tokens
       SET used_at = $3
       WHERE token_hash = $1 AND kind = $2 AND used_at IS NULL AND expires_at > $3
       RETURNING token_hash, user_id, kind, created_at, expires_at, used_at`,
      [tokenHash, kind, at],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      tokenHash: r.token_hash,
      userId: r.user_id,
      kind: r.kind as IdentityTokenKind,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      usedAt: r.used_at,
    };
  }

  async consumeEmailVerification(tokenHash: string, at: Date): Promise<IdentityTokenRow | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Read the owner first, then take the same stable user-row lock used by replacement. The
      // token is re-checked after the lock, so a replacement that won the race makes consumption
      // fail, while a successful consumption makes a waiting replacement observe verification.
      const owner = await client.query<{ user_id: string }>(
        `SELECT user_id FROM identity_tokens
         WHERE token_hash = $1 AND kind = 'email_verify'`,
        [tokenHash],
      );
      if (!owner.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const userId = owner.rows[0].user_id;
      const locked = await client.query<{ email_verified_at: Date | null }>(
        'SELECT email_verified_at FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!locked.rows[0] || locked.rows[0].email_verified_at !== null) {
        await client.query('COMMIT');
        return null;
      }
      const res = await client.query<{
        token_hash: string;
        user_id: string;
        kind: string;
        created_at: Date;
        expires_at: Date;
        used_at: Date | null;
      }>(
        `UPDATE identity_tokens
         SET used_at = $2
         WHERE token_hash = $1
           AND kind = 'email_verify'
           AND used_at IS NULL
           AND expires_at > $2
         RETURNING token_hash, user_id, kind, created_at, expires_at, used_at`,
        [tokenHash, at],
      );
      const row = res.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      await client.query(
        'UPDATE users SET email_verified_at = $2 WHERE id = $1',
        [row.user_id, at],
      );
      await client.query('COMMIT');
      return {
        tokenHash: row.token_hash,
        userId: row.user_id,
        kind: row.kind as IdentityTokenKind,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        usedAt: row.used_at,
      };
    } catch (error) {
      await rollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async issueLoginStepUp(code: LoginStepUpIssue, at: Date): Promise<boolean> {
    // One statement, atomic under the partial unique index: it inserts when the account has no code,
    // replaces one that has expired or used up its attempts, and leaves a live one alone. An
    // ineligible request selects no row to insert, but still runs the same statement.
    // `created_at` is written from the caller's clock, never defaulted from the database's, so the
    // re-issue cutoff compares like with like.
    const res = await this.pool.query(
      `INSERT INTO identity_tokens (token_hash, user_id, kind, expires_at, created_at)
       SELECT $1, $2, 'login_step_up', $3, $5 WHERE $4::boolean
       ON CONFLICT (user_id) WHERE kind = 'login_step_up'
       DO UPDATE SET token_hash = EXCLUDED.token_hash,
                     expires_at = EXCLUDED.expires_at,
                     created_at = $5,
                     attempts = 0
        WHERE identity_tokens.expires_at <= $5
           OR (identity_tokens.attempts >= $6 AND identity_tokens.created_at <= $7)
       RETURNING 1`,
      [code.tokenHash, code.userId, code.expiresAt, code.eligible, at, code.maxAttempts, code.reissueCutoff],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async checkLoginStepUp(check: LoginStepUpCheck, at: Date): Promise<boolean> {
    // The match and the miss are disjoint (`=` and `<>` on the same row), so at most one of them
    // touches it. The delete makes a code single-use: a concurrent second check finds no row.
    // Postgres runs a data-modifying CTE even when the outer query does not read it.
    const res = await this.pool.query<{ consumed: boolean }>(
      `WITH hit AS (
         DELETE FROM identity_tokens
          WHERE user_id = $1 AND kind = 'login_step_up' AND $3::boolean
            AND token_hash = $2 AND expires_at > $4 AND attempts < $5
         RETURNING 1
       ), miss AS (
         UPDATE identity_tokens SET attempts = attempts + 1
          WHERE user_id = $1 AND kind = 'login_step_up' AND $3::boolean
            AND token_hash <> $2 AND expires_at > $4 AND attempts < $5
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM hit) AS consumed`,
      [check.userId, check.tokenHash, check.checked, at, check.maxAttempts],
    );
    return res.rows[0]?.consumed === true;
  }

  async discardEmailVerification(tokenHash: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM identity_tokens WHERE token_hash = $1 AND kind = 'email_verify' AND used_at IS NULL`,
      [tokenHash],
    );
  }

  async discardLoginStepUp(userId: string, tokenHash: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM identity_tokens WHERE user_id = $1 AND kind = 'login_step_up' AND token_hash = $2`,
      [userId, tokenHash],
    );
  }
}

export class PgWebAuthnLoginChallengesRepository implements WebAuthnLoginChallengesRepository {
  constructor(private readonly pool: Pool) {}

  async upsert(challenge: NewWebAuthnLoginChallenge): Promise<void> {
    await this.pool.query(
      `INSERT INTO webauthn_login_challenges (challenge_hash, user_id, expires_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (challenge_hash) DO UPDATE SET user_id = EXCLUDED.user_id, expires_at = EXCLUDED.expires_at`,
      [challenge.challengeHash, challenge.userId, challenge.expiresAt],
    );
  }

  async consume(challengeHash: string, at: Date): Promise<WebAuthnLoginChallengeRow | null> {
    const res = await this.pool.query<{
      challenge_hash: string;
      user_id: string | null;
      expires_at: Date;
    }>(
      `DELETE FROM webauthn_login_challenges
       WHERE challenge_hash = $1 AND expires_at > $2
       RETURNING challenge_hash, user_id, expires_at`,
      [challengeHash, at],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      challengeHash: r.challenge_hash,
      userId: r.user_id,
      expiresAt: r.expires_at,
    };
  }

  async cleanup(at: Date): Promise<void> {
    await this.pool.query('DELETE FROM webauthn_login_challenges WHERE expires_at <= $1', [at]);
  }
}

export class PgWebAuthnCredentialsRepository implements WebAuthnCredentialsRepository {
  constructor(private readonly pool: Pool) {}

  async create(credential: NewWebAuthnCredential): Promise<WebAuthnCredentialRow> {
    const res = await this.pool.query<{
      id: Buffer;
      user_id: string;
      public_key: Buffer;
      sign_count: string;
      transports: string[];
      name: string;
      created_at: Date;
      last_used_at: Date | null;
    }>(
      `INSERT INTO webauthn_credentials (id, user_id, public_key, sign_count, transports, name)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, user_id, public_key, sign_count, transports, name, created_at, last_used_at`,
      [
        credential.id,
        credential.userId,
        credential.publicKey,
        credential.signCount,
        credential.transports,
        credential.name,
      ],
    );
    const r = res.rows[0]!;
    return {
      id: r.id,
      userId: r.user_id,
      publicKey: r.public_key,
      signCount: parseInt(r.sign_count, 10),
      transports: r.transports,
      name: r.name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    };
  }

  async findByCredentialId(id: Buffer): Promise<WebAuthnCredentialRow | null> {
    const res = await this.pool.query<{
      id: Buffer;
      user_id: string;
      public_key: Buffer;
      sign_count: string;
      transports: string[];
      name: string;
      created_at: Date;
      last_used_at: Date | null;
    }>(
      `SELECT id, user_id, public_key, sign_count, transports, name, created_at, last_used_at
       FROM webauthn_credentials
       WHERE id = $1`,
      [id],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      userId: r.user_id,
      publicKey: r.public_key,
      signCount: parseInt(r.sign_count, 10),
      transports: r.transports,
      name: r.name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    };
  }

  async listForUser(userId: string): Promise<WebAuthnCredentialRow[]> {
    const res = await this.pool.query<{
      id: Buffer;
      user_id: string;
      public_key: Buffer;
      sign_count: string;
      transports: string[];
      name: string;
      created_at: Date;
      last_used_at: Date | null;
    }>(
      `SELECT id, user_id, public_key, sign_count, transports, name, created_at, last_used_at
       FROM webauthn_credentials
       WHERE user_id = $1
       ORDER BY created_at ASC`,
      [userId],
    );
    return res.rows.map(r => ({
      id: r.id,
      userId: r.user_id,
      publicKey: r.public_key,
      signCount: parseInt(r.sign_count, 10),
      transports: r.transports,
      name: r.name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  async updateSignCount(id: Buffer, signCount: number, at: Date): Promise<void> {
    const res = await this.pool.query(
      `UPDATE webauthn_credentials
       SET sign_count = $2, last_used_at = $3
       WHERE id = $1 AND (sign_count = 0 OR sign_count < $2)
       RETURNING id`,
      [id, signCount, at],
    );
    if (res.rowCount === 0) {
      throw new Error('ConcurrentAssertionError'); // Captured in service layer
    }
  }

  async delete(id: Buffer): Promise<void> {
    await this.pool.query('DELETE FROM webauthn_credentials WHERE id = $1', [id]);
  }

  async countForUser(userId: string): Promise<number> {
    const res = await this.pool.query<{ count: string }>(
      'SELECT COUNT(*) as count FROM webauthn_credentials WHERE user_id = $1',
      [userId],
    );
    return parseInt(res.rows[0]!.count, 10);
  }
}
