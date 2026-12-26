/**
 * @packageDocumentation
 * Repository contracts and row types for the relational projections and identity
 * tables. These are driver-agnostic interfaces; the Postgres implementations live
 * in `./pg/repositories`. Domain enumerations are reused from the domain packages
 * so the DB layer and the engine can never drift.
 */

import type { Variant } from '@chess-platform/core';
import type { ResultString, Termination, TimeControl, GameEvent } from '@chess-platform/game';
/** Time-control speed bucket (mirror of `classifySpeed` in @chess-platform/game). */
export type Speed = 'ultrabullet' | 'bullet' | 'blitz' | 'rapid' | 'classical' | 'correspondence';
/** Every speed, fastest first; with a variant, each names an independent rating pool (ADR-0150). */
export const SPEEDS: readonly Speed[] = ['ultrabullet', 'bullet', 'blitz', 'rapid', 'classical', 'correspondence'];

/** RBAC roles enforced at the gateway and re-checked in services. */
export type Role = 'user' | 'guest' | 'coach' | 'tournament_director' | 'moderator' | 'admin';

// --- Users / identity ------------------------------------------------------

export interface UserRow {
  readonly id: string;
  readonly handle: string;
  readonly email: string | null;
  readonly emailVerifiedAt: Date | null;
  readonly emailHash: Buffer | null;
  readonly country: string | null;
  readonly flags: Record<string, unknown>;
  readonly createdAt: Date;
}

export interface NewUser {
  readonly id: string;
  readonly handle: string;
  readonly email?: string | null;
  readonly emailVerifiedAt?: Date | null;
  readonly emailHash?: Buffer | null;
  readonly country?: string | null;
}

/** How the name of a deleted account starts. Nobody can register one like it. */
export const DELETED_HANDLE_PREFIX = 'deleted-';

/**
 * What stops a deletion: a game with another person, a tournament that is not over, or a team whose other members
 * would lose its owner. `missing`: there is no such account.
 */
export type AccountDeletion = 'deleted' | 'active_human_game' | 'in_tournament' | 'owns_team' | 'missing';

export interface UsersRepository {
  dailyHistory(userId:string):Promise<{day:number;onTime:boolean}[]>;
  solveDaily(userId:string,day:number,onTime:boolean):Promise<void>;
  readCollection(userId: string, kind: 'stars'|'library'|'profile'): Promise<{revision:number; items:unknown[]}>;
  saveCollection(userId: string, kind: 'stars'|'library'|'profile', revision:number, items:unknown[]): Promise<boolean>;
  /** Apply line changes in storage without transferring the existing library. */
  mergeLibrary?(userId:string,revision:number,changes:unknown[],excluded:string[]):Promise<'saved'|'full'|'stale'>;
  create(user: NewUser): Promise<UserRow>;
  /** Atomically create the user, password credential, and initial role. */
  createWithPasswordAndRole(user: NewUser, secretHash: string, role: Role): Promise<UserRow>;
  /** Atomically create an account that has the `guest` role and no way to sign in again. */
  createGuest(user: NewUser): Promise<UserRow>;
  /** Atomically turn a guest into the account described, under the same id. Null when it is no guest. */
  upgradeGuest(user: NewUser, secretHash: string): Promise<UserRow | null>;
  /** The account that this Google subject signs in, if any. */
  findByGoogle(subject: string): Promise<UserRow | null>;
  /** Let this Google subject sign the account in. False when either of them is already taken. */
  linkGoogle(userId: string, subject: string): Promise<boolean>;
  /**
   * Atomically create an account without a password that this Google subject signs in. `ownsEmail` marks its address as
   * verified. With the id of a guest, that guest becomes the account and keeps their games.
   */
  createWithGoogle(user: NewUser, subject: string, guestId: string | null, ownsEmail: boolean): Promise<UserRow>;
  /**
   * Atomically delete everything that is about this account alone and take its name, address and ways to sign in away.
   * Its id stays, so the games of its opponents still have two players. `findByHandle` no longer finds it.
   */
  deleteAccount(userId: string): Promise<AccountDeletion>;
  findById(id: string): Promise<UserRow | null>;
  /**
   * Resolve many users in one round trip. Rows come back in an unspecified order and ids that
   * name nobody are simply absent, so callers must key the result themselves rather than zip it
   * against the input.
   *
   * This exists for the GraphQL read layer (ADR-0073): a query that walks a list of edges asks for
   * one user per node, and without a multi-key read that is N queries no batching layer can fold
   * into fewer. Deduplication alone cannot bound it — 200 distinct followers are 200 distinct ids.
   */
  findByIds(ids: readonly string[]): Promise<readonly UserRow[]>;
  findByHandle(handle: string): Promise<UserRow | null>;
  findByEmail(email: string): Promise<UserRow | null>;
  markEmailVerified(userId: string, at: Date): Promise<void>;
  /** Upsert the argon2id-encoded password hash for a user. */
  setPassword(userId: string, secretHash: string): Promise<void>;
  getPasswordHash(userId: string): Promise<string | null>;
  addRole(userId: string, role: Role): Promise<void>;
  rolesOf(userId: string): Promise<Role[]>;
}

// --- Identity Tokens -------------------------------------------------------

export type IdentityTokenKind = 'password_reset' | 'email_verify' | 'webauthn_register' | 'login_step_up';

export interface IdentityTokenRow {
  readonly tokenHash: string;
  readonly userId: string;
  readonly kind: IdentityTokenKind;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
}

export interface NewIdentityToken {
  readonly tokenHash: string;
  readonly userId: string;
  readonly kind: IdentityTokenKind;
  readonly expiresAt: Date;
}

export interface IdentityTokensRepository {
  create(token: NewIdentityToken): Promise<IdentityTokenRow>;
  /** Atomically supersede every unused token of the same kind for this user. */
  replaceActive(token: NewIdentityToken, at: Date): Promise<IdentityTokenRow>;
  /** Issue at most one usable password-reset token per account; never supersede a live link. */
  issuePasswordReset(token: Omit<NewIdentityToken, 'kind'>, at: Date): Promise<boolean>;
  /** Discard only this unused reset token after a definitively undelivered email. */
  discardPasswordReset(tokenHash: string): Promise<void>;
  /**
   * Atomically issue a replacement only while the owning user's email remains unverified.
   *
   * With `reissueCutoff` — the path anyone can trigger — it issues only when no unused verification
   * token was issued after the cutoff, so repeated triggers cannot flood the inbox, and it leaves
   * earlier links valid rather than superseding them, so nobody can invalidate the owner's link by
   * asking for another. Without it, earlier unused links are superseded as before.
   */
  replaceActiveEmailVerification(
    token: Omit<NewIdentityToken, 'kind'>,
    at: Date,
    reissueCutoff?: Date,
  ): Promise<IdentityTokenRow | null>;
  /** Atomically consume a token. Returns null if missing, expired, or already used. */
  consume(tokenHash: string, kind: IdentityTokenKind, at: Date): Promise<IdentityTokenRow | null>;
  /** Atomically consume an email token and mark its owning user verified. */
  consumeEmailVerification(tokenHash: string, at: Date): Promise<IdentityTokenRow | null>;
  /**
   * Issue a login step-up code, unless the account already has a live one. An expired code is
   * replaced; one that has used up its attempts is replaced only if it was issued at or before
   * `reissueCutoff`, so someone who knows the password cannot burn and re-mint codes back to back.
   *
   * `eligible` is decided by the caller, which passes `false` whenever no code should be sent. The
   * statement is issued either way, so the request costs about the same whichever it is. Resolves
   * to whether a code was issued, which is the only case where the caller sends it.
   */
  issueLoginStepUp(code: LoginStepUpIssue, at: Date): Promise<boolean>;
  /**
   * Check a login step-up code. It deletes the account's live code if `tokenHash` matches;
   * otherwise it counts a failed attempt. It does either only when `checked` is true, which the
   * caller sets only once the password is known to be right; the statement is issued either way.
   * Resolves to whether the code matched and was used up.
   */
  checkLoginStepUp(check: LoginStepUpCheck, at: Date): Promise<boolean>;
  /**
   * Drop the account's step-up code if it is still `tokenHash`: used when its email could not be
   * delivered, so the owner's next attempt issues a fresh code instead of waiting out this one.
   */
  discardLoginStepUp(userId: string, tokenHash: string): Promise<void>;
  /**
   * Drop one unused verification token whose email could not be delivered, so it neither counts
   * toward the re-send cooldown nor lingers as a link nobody received. Other links are untouched.
   */
  discardEmailVerification(tokenHash: string): Promise<void>;
}

export interface LoginStepUpIssue {
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly eligible: boolean;
  readonly maxAttempts: number;
  readonly reissueCutoff: Date;
}

export interface LoginStepUpCheck {
  readonly userId: string;
  readonly tokenHash: string;
  readonly checked: boolean;
  readonly maxAttempts: number;
}

// --- WebAuthn Credentials ----------------------------------------------------

export interface WebAuthnLoginChallengeRow {
  readonly challengeHash: string;
  readonly userId: string | null;
  readonly expiresAt: Date;
}

export interface NewWebAuthnLoginChallenge {
  readonly challengeHash: string;
  readonly userId: string | null;
  readonly expiresAt: Date;
}

export interface WebAuthnLoginChallengesRepository {
  upsert(challenge: NewWebAuthnLoginChallenge): Promise<void>;
  consume(challengeHash: string, at: Date): Promise<WebAuthnLoginChallengeRow | null>;
  cleanup(at: Date): Promise<void>;
}

export interface WebAuthnCredentialRow {
  readonly id: Buffer;            // credential ID (byte array)
  readonly userId: string;
  readonly publicKey: Buffer;
  readonly signCount: number;
  readonly transports: string[];
  readonly name: string;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
}

export interface NewWebAuthnCredential {
  readonly id: Buffer;
  readonly userId: string;
  readonly publicKey: Buffer;
  readonly signCount: number;
  readonly transports: string[];
  readonly name: string;
}

export interface WebAuthnCredentialsRepository {
  create(credential: NewWebAuthnCredential): Promise<WebAuthnCredentialRow>;
  findByCredentialId(id: Buffer): Promise<WebAuthnCredentialRow | null>;
  listForUser(userId: string): Promise<WebAuthnCredentialRow[]>;
  updateSignCount(id: Buffer, signCount: number, at: Date): Promise<void>;
  delete(id: Buffer): Promise<void>;
  countForUser(userId: string): Promise<number>;
}

// --- Sessions --------------------------------------------------------------

export interface SessionRow {
  readonly id: string;
  readonly userId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly rotatedFrom: string | null;
  readonly lastSeenAt: Date | null;
  readonly lastIp: string | null;
  readonly lastUserAgent: string | null;
  /**
   * Request metadata captured when the session was created. Unlike the `last*` fields these are
   * always populated, so they are what a session list can actually identify a session by.
   */
  readonly createdIp: string | null;
  readonly createdUserAgent: string | null;
}

export interface NewSession {
  readonly id: string;
  readonly userId: string;
  readonly refreshHash: string;
  readonly expiresAt: Date;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly rotatedFrom?: string | null;
}

export type SessionRotationResult =
  | { readonly status: 'rotated'; readonly previous: SessionRow; readonly replacement: SessionRow }
  | { readonly status: 'missing' }
  | { readonly status: 'revoked'; readonly previous: SessionRow }
  | { readonly status: 'expired'; readonly previous: SessionRow };

export interface SessionsRepository {
  create(session: NewSession): Promise<SessionRow>;
  /** Return a non-revoked, non-expired session, or null. */
  findActiveById(id: string): Promise<SessionRow | null>;
  findByRefreshHash(refreshHash: string): Promise<SessionRow | null>;
  /** Atomically consume a refresh token and insert its replacement session. */
  rotate(refreshHash: string, replacement: NewSession, at: Date): Promise<SessionRotationResult>;
  /** Record activity (last_seen_at / last_ip / last_user_agent). */
  touch(id: string, at: Date, ip?: string | null, userAgent?: string | null): Promise<void>;
  /**
   * Revoke a session, atomically and idempotently.
   *
   * Returns `true` only for the call that performed the transition, so a caller that must act
   * exactly once per revocation (writing an audit record, say) can do so without a read-then-write
   * race between two concurrent revocations of the same session.
   */
  revoke(id: string, at: Date): Promise<boolean>;
  /** Atomically revoke one user-owned rotation chain, or return null when the root is not theirs. */
  revokeChainForUser(userId: string, rootId: string, at: Date): Promise<number | null>;
  /** Atomically revoke every live session for a user, serialized against refresh rotation. */
  revokeAllForUser(userId: string, at: Date): Promise<number>;
  /** Every session ever created for the user, including revoked and expired rows. */
  listForUser(userId: string): Promise<SessionRow[]>;
}

// --- Ratings ---------------------------------------------------------------

/** One player's rating in one pool. A pool is a variant and a speed; pools never share a rating. */
export interface RatingRow {
  readonly userId: string;
  readonly variant: Variant;
  readonly speed: Speed;
  readonly rating: number;
  readonly rd: number;
  readonly vol: number;
  readonly updatedAt: Date;
}

/** One rated game as the player whose history is read saw it. */
export interface RatedGameRow {
  readonly gameId: string;
  readonly at: Date;
  readonly white: boolean;
  /** 1 for a win, 0.5 for a draw, 0 for a loss. */
  readonly score: number;
  /** After the game. */
  readonly rating: number;
  readonly opponentId: string;
  /** Before the game. */
  readonly opponentRating: number;
  readonly termination: Termination | null;
}

/**
 * Read-only: ratings change only through the rating applier (`PgRatingsApplier`), which applies each
 * rated result exactly once from the event log.
 */
export interface RatingsRepository {
  get(userId: string, variant: Variant, speed: Speed): Promise<RatingRow | null>;
  /** Exact requested player pools in one read; missing pools are omitted, never defaulted. */
  getMany(pools: readonly Pick<RatingRow, 'userId' | 'variant' | 'speed'>[]): Promise<RatingRow[]>;
  /** Every pool the player has a rating in, by variant and then fastest speed first. */
  listForUser(userId: string): Promise<RatingRow[]>;
  leaderboard(variant: Variant, speed: Speed, limit: number): Promise<RatingRow[]>;
  /** The latest `limit` rated games of one pool, oldest first. */
  ratedGames(userId: string, variant: Variant, speed: Speed, limit: number): Promise<RatedGameRow[]>;
  /** What both players were rated when these games began, by game ID. Games that were not rated are left out. */
  ratingsBefore(gameIds: readonly string[]): Promise<ReadonlyMap<string, SeatRatings>>;
}

export interface SeatRatings { readonly white: number; readonly black: number }

// --- Games projection ------------------------------------------------------

export interface GameSummaryRow {
  readonly id: string;
  readonly variant: Variant;
  readonly rated: boolean;
  readonly speed: Speed;
  readonly whiteId: string | null;
  readonly blackId: string | null;
  readonly result: ResultString | null;
  readonly termination: Termination | null;
  readonly plyCount: number;
  readonly lastSeq: number;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
}

export interface GameStart {
  readonly inheritVacation?:boolean;
  readonly id: string;
  readonly variant: Variant;
  readonly rated: boolean;
  readonly speed: Speed;
  readonly whiteId: string | null;
  readonly blackId: string | null;
  readonly startedAt: Date;
}

export interface GameFinish {
  readonly result: ResultString;
  readonly termination: Termination;
  readonly plyCount: number;
  readonly lastSeq: number;
  readonly endedAt: Date;
}

/**
 * Read side of the `games` projection. Rows are written only by the creation transactions
 * ({@link SeekAcceptor}, {@link GameStarter}) and the event-log projector (ADR-0147).
 */
export interface GamesRepository {
  league?(start:Date,end:Date):Promise<Array<{player:string;wins:number;draws:number;games:number}>>;
  findById(id: string): Promise<GameSummaryRow | null>;
  recentForUser(userId: string, limit: number, before?: string, opponentId?: string): Promise<GameSummaryRow[]>;
  recordForUser(userId: string, opponentId?: string): Promise<{wins:number; draws:number; losses:number}>;
  /** Games whose clock is running at `now`: rated ones first, then by the ratings of both players. Daily games only when asked for by speed. */
  live(which: { readonly speed?: Speed; readonly playerId?: string }, now: Date, limit: number): Promise<GameSummaryRow[]>;
  /** The latest games that were played out, newest first. */
  latestFinished(speed: Speed | undefined, limit: number): Promise<GameSummaryRow[]>;
}

// --- Seeks / lobby ---------------------------------------------------------

/**
 * The creator's color preference for a seek. `random` (the default) lets the
 * pairing step assign sides; `white`/`black` request that specific side.
 */
export type SeekColor = 'white' | 'black' | 'random';

/**
 * Deterministic TTL for open seeks (10 minutes). An unaccepted seek past this age
 * expires, is omitted from open-seek listings, cannot be accepted, and is purged by cleanup.
 */
export const SEEK_TTL_MS = 10 * 60 * 1000;

/** Persisted seek plus its optional acceptance receipt and denormalized creator handle. */
export interface SeekRow {
  readonly recipientId?: string;
  readonly recipientHandle?: string;
  readonly id: string;
  readonly creatorId: string;
  /**
   * Human-readable handle of the seek creator. Resolved from user repository or database
   * join, ensuring opponent identity is available without relying on optional GraphQL.
   * Null when the creator is missing, unresolvable, or deleted.
   */
  readonly creatorHandle?: string | null;
  readonly variant: Variant;
  readonly timeControl: TimeControl;
  readonly rated: boolean;
  readonly color: SeekColor;
  readonly minRating: number | null;
  readonly maxRating: number | null;
  readonly createdAt: Date;
  readonly gameId: string | null;
  readonly acceptedAt: Date | null;
}

/** Values required to publish a new open seek before any acceptance receipt exists. */
export interface NewSeek {
  readonly recipientId?: string;
  readonly recipientHandle?: string;
  readonly id: string;
  readonly creatorId: string;
  /** Optional creator handle if known at seek creation time. */
  readonly creatorHandle?: string | null;
  readonly variant: Variant;
  readonly timeControl: TimeControl;
  readonly rated: boolean;
  /** Defaults to `random` when omitted. */
  readonly color?: SeekColor;
  readonly minRating?: number | null;
  readonly maxRating?: number | null;
}

export interface SeeksRepository {
  create(seek: NewSeek): Promise<SeekRow>;
  /** Finds a seek by public id, returning `null` when the id is unknown or malformed. */
  findById(id: string): Promise<SeekRow | null>;
  /** Returns open seeks. If `creatorId` is provided, also includes that user's latest match receipt. */
  listOpen(limit: number, creatorId?: string): Promise<SeekRow[]>;
  /** Removes an open seek. Returns false when it is missing or has already been accepted. */
  remove(id: string): Promise<boolean>;
  cleanup(at: Date): Promise<void>;
}

export interface SeekAcceptor {
  /**
   * Atomically claims a seek and creates the corresponding game.
   * Both operations happen in a single transaction.
   * Returns the updated seek on success, or null if the seek is missing/already claimed.
   */
  accept(seekId: string, gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<SeekRow | null>;
}

/**
 * Starts a game that no seek produced (today: games against an engine bot).
 * Events and the summary row commit together, for the same reason SeekAcceptor
 * does it: a crash between them would leave an event log no game row points at.
 */
export interface GameStarter {
  /** Returns false when `gameId` already exists, so the caller can treat a retry as a no-op. */
  start(gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<boolean>;
}


// --- Tournaments -----------------------------------------------------------

import type { TournamentSnapshot, ArenaSnapshot } from '@chess-platform/tournament';

export type TournamentAnySnapshot = TournamentSnapshot | ArenaSnapshot;

/**
 * Narrow a stored snapshot to the Arena variant. Both snapshot shapes carry a
 * `config.format` discriminant, so this lets callers branch on the format
 * without unsafe casts.
 */
export function isArenaSnapshot(snapshot: TournamentAnySnapshot): snapshot is ArenaSnapshot {
  return snapshot.config.format === 'arena';
}

export interface TournamentSummaryRow {
  readonly id: string;
  readonly name: string;
  readonly format: 'round_robin' | 'swiss' | 'arena';
  readonly state: 'registration' | 'running' | 'finished';
  readonly daily?:boolean;
  readonly participantCount: number;
}

export interface TournamentsRepository {
  /** Lock-free snapshot and server-time sample from one database statement. */
  readArena(id: string, simulationClock?: () => number, signal?: AbortSignal): Promise<{ snapshot: ArenaSnapshot; nowMs: number } | null>;
  /** Short atomic Arena decision. Database time is sampled AFTER row-lock acquisition.
   * The callback must be synchronous and perform no external work. simulationClock is
   * used only by the in-memory test adapter; PostgreSQL never calls it. */
  mutateArena(id: string, apply: (snapshot: ArenaSnapshot, nowMs: number) => ArenaSnapshot,
    simulationClock?: () => number, signal?: AbortSignal): Promise<ArenaSnapshot | null>;
  /** Rotating keyset scan; database-owned time determines due membership. */
  listArenaWorkAfter(afterId: string | null, limit: number, signal?: AbortSignal, throughSequence?: string | null): Promise<string[]>;
  /** Database-assigned membership sequence, including not-yet-due rows.
   * Later memberships wait for a new cycle regardless of their tournament IDs. */
  arenaWorkCeiling(signal?: AbortSignal): Promise<string | null>;
  save(snapshot: TournamentAnySnapshot, expectedVersion: number): Promise<void>;
  findById(id: string, signal?: AbortSignal): Promise<{ snapshot: TournamentAnySnapshot; version: number } | null>;
  list(limit: number): Promise<TournamentSummaryRow[]>;
  /** Running tournaments plus finished ones with terminal outcomes still requiring confirmation. */
  listRecoverableIdsAfter(afterId: string | null, limit: number): Promise<string[]>;
}


