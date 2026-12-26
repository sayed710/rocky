import { openingVacations } from '@chess-platform/persistence';
/**
 * @packageDocumentation
 * In-memory implementations of every repository the API consumes. They exist so
 * the whole service can be exercised end-to-end — in tests and in local dev —
 * with zero external infrastructure, while behaving like the Postgres
 * implementations (case-insensitive handles, active-session filtering, ordering).
 * The Postgres implementations remain the production wiring; these fakes are the
 * contract's executable specification.
 */

import type { Variant } from '@chess-platform/core';
import { randomBytes } from 'node:crypto';
import type {
  AccountDeletion,
  GameFinish,
  GamesRepository,
  GameStart,
  GameSummaryRow,
  NewSeek,
  NewSession,
  NewUser,
  RatedGameRow,
  SeatRatings,
  RatingRow,
  RatingsRepository,
  Role,
  SeekAcceptor,
  Speed,
  GameStarter,
  SeekRow,
  SeeksRepository,
  SessionRow,
  SessionsRepository,
  UserRow,
  UsersRepository,
  TournamentsRepository,
  TournamentSummaryRow,
  TournamentAnySnapshot,
  IdentityTokenKind,
  IdentityTokenRow,
  NewIdentityToken,
  LoginStepUpIssue,
  LoginStepUpCheck,
  IdentityTokensRepository,
} from '@chess-platform/persistence';
import { ArenaFormatMismatchError, assertArenaMutation, DELETED_HANDLE_PREFIX, DuplicateUserError, VersionConflictError, SEEK_TTL_MS, SPEEDS } from '@chess-platform/persistence';

import { InMemoryLearningRepository } from '@chess-platform/learning';
import type { AuditEntry, AuditRepository } from './ports/audit';
import type { Clock } from './ports/clock';
import { InMemoryEventStore } from '@chess-platform/persistence';
import { InMemoryStudyPartnerRepository, InMemoryMistakesRepository, InMemoryPuzzleRatingsRepository, InMemoryNotificationsRepository, InMemoryPlayerReportsRepository, playerReportAuditMeta } from '@chess-platform/persistence';
import { InMemoryAntiCheatReportRepository, InMemoryBotBehaviorReportRepository } from '@chess-platform/anti-cheat';
import { flagDeadline, Game, type GameEvent } from '@chess-platform/game';
import { systemClock } from './ports/clock';
import type { Repositories } from './deps';

export class InMemoryUsersRepository implements UsersRepository {
  private readonly daily=new Map<string,Map<number,boolean>>();
  async dailyHistory(userId:string){
    return [...(this.daily.get(userId)??[])].map(([day,onTime])=>({day,onTime})).sort((a,b)=>b.day-a.day);
  }
  async solveDaily(userId:string,day:number,onTime:boolean){
    const rows=this.daily.get(userId)??new Map<number,boolean>();
    if(!rows.has(day))rows.set(day,onTime);
    this.daily.set(userId,rows);
  }
  private readonly collections = new Map<string,{revision:number;items:unknown[]}>();

  async readCollection(userId:string, kind:'stars'|'library'|'profile') {
    return structuredClone(this.collections.get(userId+'/'+kind) ?? {revision:0,items:[]});
  }

  async saveCollection(userId:string, kind:'stars'|'library'|'profile', revision:number, items:unknown[]) {
    const key = userId+'/'+kind;
    if ((this.collections.get(key)?.revision ?? 0) !== revision) return false;
    this.collections.set(key,{revision:revision+1,items:structuredClone(items)});
    return true;
  }
  private readonly byId = new Map<string, UserRow>();
  private readonly passwords = new Map<string, string>();
  private readonly roles = new Map<string, Set<Role>>();
  private readonly retired = new Set<string>();
  /** Google subject to user id. */
  private readonly google = new Map<string, string>();

  constructor(private readonly clock: Clock = systemClock) {}

  async create(user: NewUser): Promise<UserRow> {
    if (this.hasHandle(user.handle)) throw new DuplicateUserError();
    return this.insert(user);
  }

  async createWithPasswordAndRole(user: NewUser, secretHash: string, role: Role): Promise<UserRow> {
    // Deliberately contains no await: duplicate check + all three writes happen
    // in one JavaScript turn, mirroring the Postgres transaction in tests.
    if (this.hasHandle(user.handle)) throw new DuplicateUserError();
    // Mirror the CITEXT UNIQUE constraint on users.email (migration 0007).
    if (user.email && (await this.findByEmail(user.email))) throw new DuplicateUserError();
    const row = this.insert(user);
    this.passwords.set(row.id, secretHash);
    this.roles.set(row.id, new Set([role]));
    return row;
  }

  async createGuest(user: NewUser): Promise<UserRow> {
    if (this.hasHandle(user.handle)) throw new DuplicateUserError();
    const row = this.insert(user);
    this.roles.set(row.id, new Set(['guest']));
    return row;
  }

  async upgradeGuest(user: NewUser, secretHash: string): Promise<UserRow | null> {
    const guest = this.byId.get(user.id);
    if (!guest || !this.roles.get(user.id)?.has('guest')) return null;
    if (this.hasHandle(user.handle) || (user.email && this.hasEmail(user.email))) throw new DuplicateUserError();
    const row = { ...guest, handle: user.handle, email: user.email ?? null, emailHash: user.emailHash ?? null };
    this.byId.set(row.id, row);
    this.passwords.set(row.id, secretHash);
    this.roles.set(row.id, new Set(['user']));
    return row;
  }

  async findByGoogle(subject: string): Promise<UserRow | null> {
    return this.byId.get(this.google.get(subject) ?? '') ?? null;
  }

  async linkGoogle(userId: string, subject: string): Promise<boolean> {
    if (this.google.has(subject) || [...this.google.values()].includes(userId)) return false;
    this.google.set(subject, userId);
    return true;
  }

  async createWithGoogle(user: NewUser, subject: string, guestId: string | null, ownsEmail: boolean): Promise<UserRow> {
    if (this.google.has(subject) || this.hasHandle(user.handle) || (user.email && this.hasEmail(user.email))) throw new DuplicateUserError();
    const guest = guestId !== null && this.roles.get(guestId)?.has('guest') ? this.byId.get(guestId) : undefined;
    const row: UserRow = {
      ...(guest ?? this.insert(user)), handle: user.handle, email: user.email ?? null, emailHash: user.emailHash ?? null,
      emailVerifiedAt: ownsEmail ? new Date(this.clock.now()) : null,
    };
    this.byId.set(row.id, row);
    this.roles.set(row.id, new Set(['user']));
    this.google.set(subject, row.id);
    return row;
  }

  /** What stops a deletion, for tests: teams and tournaments live in other fakes. */
  deletionBlock: AccountDeletion | null = null;

  async deleteAccount(userId: string): Promise<AccountDeletion> {
    if (this.deletionBlock) return this.deletionBlock;
    const user = this.byId.get(userId);
    if (!user || user.flags['deleted']) return 'missing';
    this.retired.add(user.handle.toLowerCase());
    this.byId.set(userId, {
      ...user, handle: DELETED_HANDLE_PREFIX + randomBytes(8).toString('hex'),
      email: null, emailHash: null, emailVerifiedAt: null, country: null, flags: { ...user.flags, deleted: true },
    });
    this.passwords.delete(userId);
    for (const [subject, id] of this.google) if (id === userId) this.google.delete(subject);
    this.roles.delete(userId);
    this.daily.delete(userId);
    for (const kind of ['stars', 'library', 'profile']) this.collections.delete(userId + '/' + kind);
    return 'deleted';
  }

  private hasEmail(email: string): boolean {
    return [...this.byId.values()].some((row) => row.email?.toLowerCase() === email.toLowerCase());
  }

  private insert(user: NewUser): UserRow {
    const row: UserRow = {
      id: user.id,
      handle: user.handle,
      email: user.email ?? null,
      emailHash: user.emailHash ?? null,
      emailVerifiedAt: null,
      country: user.country ?? null,
      flags: {},
      createdAt: new Date(this.clock.now()),
    };
    this.byId.set(row.id, row);
    return row;
  }

  private hasHandle(handle: string): boolean {
    const lower = handle.toLowerCase();
    if (this.retired.has(lower)) return true;
    for (const row of this.byId.values()) {
      if (row.handle.toLowerCase() === lower) return true;
    }
    return false;
  }

  async findById(id: string): Promise<UserRow | null> {
    return this.byId.get(id) ?? null;
  }

  emailIsUnverified(id: string): boolean {
    const user = this.byId.get(id);
    return user !== undefined && user.emailVerifiedAt === null;
  }

  async findByIds(ids: readonly string[]): Promise<readonly UserRow[]> {
    // Unknown ids are dropped rather than yielding a null slot, matching the Postgres adapter:
    // `WHERE id = ANY(...)` returns the rows that exist and says nothing about the rest. Callers
    // key the result by id — neither adapter promises the input order, and relying on it would
    // pass here and fail against a real query plan.
    const found: UserRow[] = [];
    for (const id of ids) {
      const row = this.byId.get(id);
      if (row) found.push(row);
    }
    return found;
  }

  async findByEmail(email: string): Promise<UserRow | null> {
    const lower = email.toLowerCase();
    for (const row of this.byId.values()) {
      if (row.email?.toLowerCase() === lower) return row;
    }
    return null;
  }

  async markEmailVerified(userId: string, at: Date): Promise<void> {
    this.markEmailVerifiedNow(userId, at);
  }

  markEmailVerifiedNow(userId: string, at: Date): void {
    const row = this.byId.get(userId);
    if (row) {
      this.byId.set(userId, { ...row, emailVerifiedAt: at });
    }
  }

  async findByHandle(handle: string): Promise<UserRow | null> {
    const lower = handle.toLowerCase();
    for (const row of this.byId.values()) {
      if (row.handle.toLowerCase() === lower && !row.flags['deleted']) return row;
    }
    return null;
  }

  async setPassword(userId: string, secretHash: string): Promise<void> {
    this.passwords.set(userId, secretHash);
  }

  async getPasswordHash(userId: string): Promise<string | null> {
    return this.passwords.get(userId) ?? null;
  }

  /** Test-only: simulate a passwordless (passkey-only) account. */
  dropPassword(userId: string): void {
    this.passwords.delete(userId);
  }

  async addRole(userId: string, role: Role): Promise<void> {
    const set = this.roles.get(userId) ?? new Set<Role>();
    set.add(role);
    this.roles.set(userId, set);
  }

  async rolesOf(userId: string): Promise<Role[]> {
    return [...(this.roles.get(userId) ?? [])];
  }
}

interface StoredSession {
  row: SessionRow;
  refreshHash: string;
  seq: number;
}

export class InMemorySessionsRepository implements SessionsRepository {
  private readonly byId = new Map<string, StoredSession>();
  private seq = 0;

  constructor(private readonly clock: Clock = systemClock) {}

  async create(session: NewSession): Promise<SessionRow> {
    const row: SessionRow = {
      id: session.id,
      userId: session.userId,
      createdAt: new Date(this.clock.now()),
      expiresAt: session.expiresAt,
      revokedAt: null,
      rotatedFrom: session.rotatedFrom ?? null,
      lastSeenAt: null,
      lastIp: null,
      lastUserAgent: null,
      createdIp: session.ip ?? null,
      createdUserAgent: session.userAgent ?? null,
    };
    this.byId.set(row.id, { row, refreshHash: session.refreshHash, seq: this.seq++ });
    return row;
  }

  async findActiveById(id: string): Promise<SessionRow | null> {
    const stored = this.byId.get(id);
    if (!stored) return null;
    const { row } = stored;
    if (row.revokedAt || row.expiresAt.getTime() <= this.clock.now()) return null;
    return row;
  }

  async findByRefreshHash(refreshHash: string): Promise<SessionRow | null> {
    for (const stored of this.byId.values()) {
      if (stored.refreshHash === refreshHash) return stored.row;
    }
    return null;
  }

  async rotate(refreshHash: string, replacement: NewSession, at: Date) {
    let previous: StoredSession | undefined;
    for (const stored of this.byId.values()) {
      if (stored.refreshHash === refreshHash) {
        previous = stored;
        break;
      }
    }
    if (!previous) return { status: 'missing' as const };
    if (previous.row.revokedAt) return { status: 'revoked' as const, previous: previous.row };
    if (previous.row.expiresAt.getTime() <= at.getTime()) {
      return { status: 'expired' as const, previous: previous.row };
    }

    previous.row = { ...previous.row, revokedAt: at };
    const row: SessionRow = {
      id: replacement.id,
      userId: replacement.userId,
      createdAt: new Date(this.clock.now()),
      expiresAt: replacement.expiresAt,
      revokedAt: null,
      rotatedFrom: replacement.rotatedFrom ?? previous.row.id,
      lastSeenAt: null,
      lastIp: null,
      lastUserAgent: null,
      createdIp: replacement.ip ?? null,
      createdUserAgent: replacement.userAgent ?? null,
    };
    this.byId.set(row.id, { row, refreshHash: replacement.refreshHash, seq: this.seq++ });
    return { status: 'rotated' as const, previous: previous.row, replacement: row };
  }

  async touch(id: string, at: Date, ip?: string | null, userAgent?: string | null): Promise<void> {
    const stored = this.byId.get(id);
    if (!stored) return;
    stored.row = { ...stored.row, lastSeenAt: at, lastIp: ip ?? null, lastUserAgent: userAgent ?? null };
  }

  async revoke(id: string, at: Date): Promise<boolean> {
    const stored = this.byId.get(id);
    if (!stored) return false;
    // Mirrors the `WHERE revoked_at IS NULL` in the Postgres repository: only the call that performs
    // the transition reports having done it, so a test can hold this fake to the same contract.
    if (stored.row.revokedAt) return false;
    stored.row = { ...stored.row, revokedAt: at };
    return true;
  }

  async revokeChainForUser(userId: string, rootId: string, at: Date): Promise<number | null> {
    const root = this.byId.get(rootId);
    if (!root || root.row.userId !== userId) return null;

    const chain = new Set([rootId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const stored of this.byId.values()) {
        if (
          stored.row.userId === userId &&
          stored.row.rotatedFrom &&
          chain.has(stored.row.rotatedFrom) &&
          !chain.has(stored.row.id)
        ) {
          chain.add(stored.row.id);
          changed = true;
        }
      }
    }

    let revoked = 0;
    for (const id of chain) {
      const stored = this.byId.get(id)!;
      if (!stored.row.revokedAt) {
        stored.row = { ...stored.row, revokedAt: at };
        revoked += 1;
      }
    }
    return revoked;
  }

  async revokeAllForUser(userId: string, at: Date): Promise<number> {
    let revoked = 0;
    for (const stored of this.byId.values()) {
      if (stored.row.userId === userId && !stored.row.revokedAt) {
        stored.row = { ...stored.row, revokedAt: at };
        revoked += 1;
      }
    }
    return revoked;
  }

  async listForUser(userId: string): Promise<SessionRow[]> {
    return [...this.byId.values()]
      .filter((s) => s.row.userId === userId)
      .sort((a, b) => b.seq - a.seq)
      .map((s) => s.row);
  }
}

function ratingKey(userId: string, variant: Variant, speed: Speed): string {
  return `${userId}:${variant}:${speed}`;
}

export class InMemoryRatingsRepository implements RatingsRepository {
  private readonly byKey = new Map<string, RatingRow>();

  constructor(private readonly clock: Clock = systemClock) {}

  async getMany(pools: readonly Pick<RatingRow, 'userId' | 'variant' | 'speed'>[]): Promise<RatingRow[]> {
    // Match PostgreSQL's malformed UUID guard without pulling its driver into the fake.
    const keys = new Set(pools
      .filter((p) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.userId))
      .map((p) => ratingKey(p.userId, p.variant, p.speed)));
    return [...keys].flatMap((key) => {
      const row = this.byKey.get(key);
      return row ? [row] : [];
    });
  }

  async get(userId: string, variant: Variant, speed: Speed): Promise<RatingRow | null> {
    return this.byKey.get(ratingKey(userId, variant, speed)) ?? null;
  }

  async listForUser(userId: string): Promise<RatingRow[]> {
    return [...this.byKey.values()]
      .filter((r) => r.userId === userId)
      .sort((a, b) => a.variant.localeCompare(b.variant) || SPEEDS.indexOf(a.speed) - SPEEDS.indexOf(b.speed));
  }

  async leaderboard(variant: Variant, speed: Speed, limit: number): Promise<RatingRow[]> {
    return [...this.byKey.values()]
      .filter((r) => r.variant === variant && r.speed === speed)
      .sort((a, b) => b.rating - a.rating)
      .slice(0, limit);
  }

  private readonly rated = new Map<string, readonly RatedGameRow[]>();

  /** Test seeding only, oldest first. */
  seedRatedGames(userId: string, variant: Variant, speed: Speed, games: readonly RatedGameRow[]): void {
    this.rated.set(ratingKey(userId, variant, speed), games);
  }

  async ratedGames(userId: string, variant: Variant, speed: Speed, limit: number): Promise<RatedGameRow[]> {
    return (this.rated.get(ratingKey(userId, variant, speed)) ?? []).slice(-limit);
  }

  /** Test seeding only. */
  readonly seatRatings = new Map<string, SeatRatings>();
  async ratingsBefore(gameIds: readonly string[]): Promise<ReadonlyMap<string, SeatRatings>> {
    return new Map([...this.seatRatings].filter(([id]) => gameIds.includes(id)));
  }

  /** Test seeding only: production ratings change solely through the event-log rating applier. */
  async upsert(row: Omit<RatingRow, 'updatedAt'>): Promise<void> {
    this.byKey.set(ratingKey(row.userId, row.variant, row.speed), { ...row, updatedAt: new Date(this.clock.now()) });
  }
}

export class InMemoryGamesRepository implements GamesRepository {
  private readonly byId = new Map<string, GameSummaryRow>();

  /** What {@link live} reads its clocks and ratings from. */
  constructor(private readonly watched?: { readonly events: InMemoryEventStore; readonly ratings: InMemoryRatingsRepository }) {}

  async start(game: GameStart): Promise<void> {
    const row: GameSummaryRow = {
      id: game.id,
      variant: game.variant,
      rated: game.rated,
      speed: game.speed,
      whiteId: game.whiteId,
      blackId: game.blackId,
      result: null,
      termination: null,
      plyCount: 0,
      lastSeq: 0,
      startedAt: game.startedAt,
      endedAt: null,
    };
    this.byId.set(row.id, row);
  }

  /** In-memory stand-in for the PostgreSQL event-log projector's terminal write (ADR-0147). */
  async finish(id: string, finish: GameFinish): Promise<void> {
    const row = this.byId.get(id);
    if (row) {
      this.byId.set(id, {
        ...row,
        result: finish.result,
        termination: finish.termination,
        plyCount: finish.plyCount,
        lastSeq: finish.lastSeq,
        endedAt: finish.endedAt,
      });
    }
  }

  async findById(id: string): Promise<GameSummaryRow | null> {
    return this.byId.get(id) ?? null;
  }

  async league(start:Date,end:Date){
    const table=new Map<string,{player:string;wins:number;draws:number;games:number}>();
    for(const g of this.byId.values()){
      if(!g.rated||!g.whiteId||!g.blackId||g.whiteId===g.blackId||!g.endedAt||g.endedAt<start||g.endedAt>=end||
        !g.result||!['1-0','0-1','1/2-1/2'].includes(g.result))continue;
      for(const player of [g.whiteId,g.blackId]){
        const row=table.get(player)??{player,wins:0,draws:0,games:0};
        row.games++;
        if(g.result==='1/2-1/2')row.draws++;
        else if(g.result===(player===g.whiteId?'1-0':'0-1'))row.wins++;
        table.set(player,row);
      }
    }
    return [...table.values()].sort((a,b)=>3*(b.wins-a.wins)+b.draws-a.draws||b.wins-a.wins||a.player.localeCompare(b.player)).slice(0,50);
  }

  async live({ speed, playerId }: { readonly speed?: Speed; readonly playerId?: string }, now: Date, limit: number): Promise<GameSummaryRow[]> {
    const asked = [...this.byId.values()].filter((game) => game.result === null && (speed ? game.speed === speed : game.speed !== 'correspondence')
      && (!playerId || [game.whiteId, game.blackId].includes(playerId)));
    const found = await Promise.all(asked.map(async (game) => {
      const strength = await Promise.all([game.whiteId, game.blackId].map(async (id) => (id ? (await this.watched?.ratings.get(id, game.variant, game.speed))?.rating : 0) ?? 0));
      return { game, due: await this.due(game.id), strength: strength[0]! + strength[1]! };
    }));
    return found.filter(({ due }) => due !== null && due > now.getTime())
      .sort((a, b) => Number(b.game.rated) - Number(a.game.rated) || b.strength - a.strength || a.game.id.localeCompare(b.game.id))
      .slice(0, limit).map(({ game }) => game);
  }

  /** When the side to move runs out of time. A game that is over but whose row lags behind still counts as running. */
  private async due(gameId: string): Promise<number | null> {
    const stored = (await this.watched?.events.load(gameId)) ?? [];
    if (stored.length === 0) return null;
    const game = Game.fromEvents(stored.map(({ event }) => event));
    const { clock, status, timeControl } = game.snapshot();
    return status.over ? Infinity : flagDeadline(clock, game.turn, timeControl);
  }

  async latestFinished(speed: Speed | undefined, limit: number): Promise<GameSummaryRow[]> {
    return [...this.byId.values()].filter((game) => game.endedAt && game.result !== '*' && game.plyCount >= 10 && (!speed || game.speed === speed))
      .sort((a, b) => b.endedAt!.getTime() - a.endedAt!.getTime() || b.id.localeCompare(a.id)).slice(0, limit);
  }

  async recordForUser(userId: string, opponentId?: string) {
    const totals={wins:0,draws:0,losses:0};
    for(const g of await this.recentForUser(userId,this.byId.size,undefined,opponentId)){
      if(g.result==='1/2-1/2')totals.draws++;
      else if(g.result==='1-0'||g.result==='0-1'){
        if((g.whiteId===userId)===(g.result==='1-0'))totals.wins++;
        else totals.losses++;
      }
    }
    return totals;
  }

  async recentForUser(userId: string, limit: number, before?: string, opponentId?: string): Promise<GameSummaryRow[]> {
    const anchor=before ? this.byId.get(before) : undefined;
    if(before && (!anchor || (anchor.whiteId!==userId && anchor.blackId!==userId)))return [];
    const order=(a:GameSummaryRow,b:GameSummaryRow)=>
      b.startedAt.getTime()-a.startedAt.getTime() || b.id.localeCompare(a.id);
    return [...this.byId.values()]
      .filter((g) => (g.whiteId === userId && (!opponentId || g.blackId===opponentId))
        || (g.blackId === userId && (!opponentId || g.whiteId===opponentId)))
      .filter(g=>!anchor||order(g,anchor)>0)
      .sort(order)
      .slice(0, limit);
  }

  /** Test/local-dev transaction compensation used by the in-memory seek acceptor. */
  _remove(id: string): void {
    this.byId.delete(id);
  }
}

/**
 * Deterministic in-memory seek store that mirrors open-seek ordering, expiry, and
 * single-winner acceptance semantics used by the PostgreSQL implementation.
 */
export class InMemorySeeksRepository implements SeeksRepository {
  private readonly byId = new Map<string, SeekRow>();
  private seq = 0;
  private readonly order = new Map<string, number>();

  /**
   * Build the deterministic seek store used by tests and local development.
   * The supplied clock owns every lifecycle timestamp; optional game and user
   * repositories enable receipt filtering and creator-handle enrichment.
   *
   * @param clock - Source of lifecycle time for creation, expiry, and claims
   * @param games - Optional game lookup used to suppress receipts for ended games
   * @param users - Optional user lookup used to enrich creator handles
   */
  constructor(
    private readonly clock: Clock = systemClock,
    private readonly games?: GamesRepository,
    private readonly users?: UsersRepository,
    private readonly events?: InMemoryEventStore,
  ) {}

  /**
   * Create and persist a seek using the injected clock for its creation time.
   * When the caller omits `creatorHandle`, the optional user repository resolves it;
   * an unknown creator is stored explicitly as `null`.
   *
   * @param seek - Immutable seek attributes supplied by the caller
   * @returns The stored row with lifecycle fields and a normalized creator handle
   */
  async create(seek: NewSeek): Promise<SeekRow> {
    let creatorHandle = seek.creatorHandle;
    if (creatorHandle === undefined) {
      const user = this.users ? await this.users.findById(seek.creatorId) : null;
      creatorHandle = user?.handle ?? null;
    }
    const row: SeekRow = {
      id: seek.id,
      ...(seek.recipientId ? { recipientId: seek.recipientId, recipientHandle: seek.recipientHandle ?? seek.recipientId } : {}),
      creatorId: seek.creatorId,
      creatorHandle,
      variant: seek.variant,
      timeControl: seek.timeControl,
      rated: seek.rated,
      color: seek.color ?? 'random',
      minRating: seek.minRating ?? null,
      maxRating: seek.maxRating ?? null,
      createdAt: new Date(this.clock.now()),
      gameId: null,
      acceptedAt: null,
    };
    this.byId.set(row.id, row);
    this.order.set(row.id, this.seq++);
    return row;
  }

  /**
   * Look up a seek by id and normalize legacy rows whose creator handle is undefined.
   * Successful lazy resolution is cached, including an explicit `null` for an unknown user.
   *
   * @param id - Seek identifier
   * @returns The stored seek, or `null` when the id is absent
   */
  async findById(id: string): Promise<SeekRow | null> {
    const existing = this.byId.get(id);
    if (!existing) return null;
    if (existing.creatorHandle === undefined && this.users) {
      const user = await this.users.findById(existing.creatorId);
      const current = this.byId.get(id);
      if (!current) return null;
      if (current.creatorHandle !== undefined) return current;
      const enriched = { ...current, creatorHandle: user?.handle ?? null };
      this.byId.set(id, enriched);
      return enriched;
    }
    return existing;
  }

  /**
   * List active unaccepted seeks in insertion order and enrich their creator handles.
   * When `creatorId` is supplied, the creator's newest still-active acceptance receipt
   * is prepended; expired seeks and receipts for ended games are excluded.
   *
   * @param limit - Maximum number of open seeks to return
   * @param creatorId - Optional requesting creator whose latest receipt should be included
   * @returns Active open seeks, optionally preceded by the creator's latest valid receipt
   */
  async listOpen(limit: number, creatorId?: string): Promise<SeekRow[]> {
    const now = this.clock.now();
    const fiveMinsAgo = now - 5 * 60 * 1000;
    const rows = [...this.byId.values()];
    const open = rows
      .filter((s) => s.gameId === null && (!s.recipientId || s.recipientId === creatorId || s.creatorId === creatorId) && now - s.createdAt.getTime() < SEEK_TTL_MS)
      .sort((a, b) => Number(!!b.recipientId) - Number(!!a.recipientId) || (this.order.get(a.id) ?? 0) - (this.order.get(b.id) ?? 0))
      .slice(0, limit);

    const candidatesToEnrich = [...open];
    let latestCandidate: SeekRow | undefined;

    if (creatorId) {
      const matchedCandidates = rows
        .filter(
          (s) =>
            s.creatorId === creatorId &&
            s.gameId !== null &&
            s.acceptedAt !== null &&
            s.acceptedAt.getTime() > fiveMinsAgo,
        )
        .sort(
          (a, b) =>
            b.acceptedAt!.getTime() - a.acceptedAt!.getTime() ||
            (this.order.get(b.id) ?? 0) - (this.order.get(a.id) ?? 0),
        );

      for (const match of matchedCandidates) {
        if (!this.games) {
          latestCandidate = match;
          break;
        }
        const game = await this.games.findById(match.gameId!);
        // Match the PG GameEnded guard while the games projection catches up.
        if ((game && game.endedAt !== null) ||
            (await this.events?.load(match.gameId!))?.some(row=>row.event.type==='GameEnded')) {
          continue;
        }
        latestCandidate = match;
        break;
      }
      if (latestCandidate) candidatesToEnrich.push(latestCandidate);
    }

    const missingIds = [
      ...new Set(
        candidatesToEnrich
          .filter((s) => s.creatorHandle === undefined)
          .map((s) => s.creatorId),
      ),
    ];
    const userMap = new Map<string, string>();
    if (this.users && missingIds.length > 0) {
      const users = await this.users.findByIds(missingIds);
      for (const u of users) {
        userMap.set(u.id, u.handle);
      }
    }

    /** Preserve resolved handles and cache an unresolvable creator as explicit `null`. */
    const enrich = (s: SeekRow): SeekRow => {
      if (s.creatorHandle !== undefined) return s;
      const handle = userMap.get(s.creatorId);
      const enriched = { ...s, creatorHandle: handle ?? null };
      const current = this.byId.get(enriched.id);
      if (current && current.creatorHandle === undefined) {
        this.byId.set(enriched.id, { ...current, creatorHandle: enriched.creatorHandle });
      }
      return enriched;
    };

    const enrichedOpen = open.map(enrich);
    if (!creatorId || !latestCandidate) return enrichedOpen;

    return [enrich(latestCandidate), ...enrichedOpen];
  }

  /**
   * Remove an unaccepted seek while preserving accepted rows as match receipts.
   *
   * @param id - Seek identifier
   * @returns `true` only when an open seek existed and was removed
   */
  async remove(id: string): Promise<boolean> {
    const existing = this.byId.get(id);
    if (!existing || existing.gameId !== null) return false;
    this.byId.delete(id);
    this.order.delete(id);
    return true;
  }

  /** Test/local-dev compare-and-set used by the in-memory seek acceptor. */
  _claim(id: string, gameId: string, acceptedAt: Date): SeekRow | null {
    const existing = this.byId.get(id);
    if (!existing || existing.gameId !== null) return null;
    if (this.clock.now() - existing.createdAt.getTime() >= SEEK_TTL_MS) return null;
    const claimed = { ...existing, gameId, acceptedAt };
    this.byId.set(id, claimed);
    return claimed;
  }

  /** Restore only the claim owned by `gameId`, leaving a newer state untouched. */
  _releaseClaim(id: string, gameId: string): void {
    const existing = this.byId.get(id);
    if (existing?.gameId === gameId) {
      this.byId.set(id, { ...existing, gameId: null, acceptedAt: null });
    }
  }

  /** Purge open seeks and accepted receipts whose inclusive TTL boundary is at or before `at`. */
  async cleanup(at: Date): Promise<void> {
    const cutoff = at.getTime() - 5 * 60 * 1000;
    const openCutoff = at.getTime() - SEEK_TTL_MS;
    for (const [id, seek] of this.byId) {
      if (seek.gameId !== null && seek.acceptedAt && seek.acceptedAt.getTime() <= cutoff) {
        this.byId.delete(id);
        this.order.delete(id);
      } else if (seek.gameId === null && seek.createdAt.getTime() <= openCutoff) {
        this.byId.delete(id);
        this.order.delete(id);
      }
    }
  }
}

export class InMemorySeekAcceptor implements SeekAcceptor {
  constructor(
    private readonly seeks: InMemorySeeksRepository,
    private readonly events: InMemoryEventStore,
    private readonly games: InMemoryGamesRepository,
    private readonly clock: Clock,
  ) {}

  async accept(seekId: string, gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<SeekRow | null> {
    // Deliberately contains no await before the compare-and-set: only one caller
    // can claim an open seek in a single JavaScript event-loop turn.
    const claimed = this.seeks._claim(seekId, gameId, new Date(this.clock.now()));
    if (!claimed) return null;

    let eventsAppended = false;
    let gameStarted = false;
    try {
      await this.events.append(gameId, -1, gameStart.inheritVacation?openingVacations(events,this.events.currentWindows()):events);
      eventsAppended = true;
      await this.games.start(gameStart);
      gameStarted = true;
      return claimed;
    } catch (err) {
      if (eventsAppended) this.events._removeGame(gameId);
      if (gameStarted) this.games._remove(gameId);
      this.seeks._releaseClaim(seekId, gameId);
      throw err;
    }
  }
}

export class InMemoryGameStarter implements GameStarter {
  constructor(
    private readonly events: InMemoryEventStore,
    private readonly games: InMemoryGamesRepository,
  ) {}

  async start(gameId: string, events: readonly GameEvent[], gameStart: GameStart): Promise<boolean> {
    if (await this.games.findById(gameId)) return false;

    let eventsAppended = false;
    try {
      await this.events.append(gameId, -1, events);
      eventsAppended = true;
      await this.games.start(gameStart);
      return true;
    } catch (err) {
      if (eventsAppended) this.events._removeGame(gameId);
      throw err;
    }
  }
}


export class InMemoryAuditRepository implements AuditRepository {
  private readonly log: AuditEntry[] = [];

  async record(entry: AuditEntry): Promise<void> {
    this.log.push(entry);
  }

  /** All recorded entries (for assertions/inspection). */
  entries(): readonly AuditEntry[] {
    return this.log;
  }

  /** Entries whose action equals `action`. */
  withAction(action: string): readonly AuditEntry[] {
    return this.log.filter((e) => e.action === action);
  }
}

export class InMemoryTournamentsRepository implements TournamentsRepository {
  private membershipSequence = 0;
  private readonly membership = new Map<string, number>();
  private projectMembership(snapshot: TournamentAnySnapshot): void {
    const id = snapshot.config.id;
    if (snapshot.config.format !== 'arena' || snapshot.state !== 'running') this.membership.delete(id);
    else if (!this.membership.has(id)) this.membership.set(id, ++this.membershipSequence);
  }
  /** Explicit simulation authority shared by all test replicas. */
  public arenaClock?: () => number;
  async readArena(id: string, simulationClock?: () => number): Promise<{ snapshot: import('@chess-platform/tournament').ArenaSnapshot; nowMs: number } | null> {
    const stored = this.byId.get(id);
    if (!stored) return null;
    if (stored.snap.config.format !== 'arena') {
      throw new ArenaFormatMismatchError();
    }
    return { snapshot: structuredClone(stored.snap) as import('@chess-platform/tournament').ArenaSnapshot,
      nowMs: (this.arenaClock ?? simulationClock ?? (() => Date.now()))() };
  }
  async mutateArena(id: string, apply: (snapshot: import('@chess-platform/tournament').ArenaSnapshot, nowMs: number) => import('@chess-platform/tournament').ArenaSnapshot,
    simulationClock?: () => number): Promise<import('@chess-platform/tournament').ArenaSnapshot | null> {
    const stored = this.byId.get(id);
    if (!stored) return null;
    if (stored.snap.config.format !== 'arena') throw new ArenaFormatMismatchError();
    // No await between read, synchronous decision and write: one atomic simulation step.
    const before = stored.snap as import('@chess-platform/tournament').ArenaSnapshot;
    const nowMs = (this.arenaClock ?? simulationClock ?? (() => Date.now()))();
    const snapshot = apply(structuredClone(before), nowMs);
    assertArenaMutation(before, snapshot, nowMs);
    if (JSON.stringify(snapshot) !== JSON.stringify(stored.snap)) {
      this.byId.set(id, { snap: structuredClone(snapshot), version: stored.version + 1 });
      this.projectMembership(snapshot);
    }
    return structuredClone(snapshot);
  }
  async arenaWorkCeiling(signal?: AbortSignal): Promise<string | null> {
    signal?.throwIfAborted();
    return this.membership.size ? String(Math.max(...this.membership.values())) : null;
  }
  async listArenaWorkAfter(afterId: string | null, limit: number, signal?: AbortSignal, throughSequence?: string | null): Promise<string[]> {
    signal?.throwIfAborted();
    return [...this.byId.entries()].filter(([id, row]) => row.snap.config.format === 'arena'
      && row.snap.state === 'running' && (afterId === null || id > afterId)
      && (throughSequence == null || this.membership.get(id)! <= Number(throughSequence)))
      .map(([id]) => id).sort().slice(0, limit);
  }
  private readonly byId = new Map<string, { snap: TournamentAnySnapshot; version: number }>();
  private readonly order: string[] = []; // for newest-first list

  async save(snapshot: TournamentAnySnapshot, expectedVersion: number): Promise<void> {
    const existing = this.byId.get(snapshot.config.id);
    const currentVersion = existing ? existing.version : 0;
    if (currentVersion !== expectedVersion) {
      throw new VersionConflictError(snapshot.config.id, expectedVersion);
    }
    const isNew = !existing;
    this.byId.set(snapshot.config.id, { snap: structuredClone(snapshot), version: expectedVersion + 1 });
    this.projectMembership(snapshot);
    if (isNew) {
      this.order.push(snapshot.config.id);
    }
  }

  async findById(id: string): Promise<{ snapshot: TournamentAnySnapshot; version: number } | null> {
    const stored = this.byId.get(id);
    return stored ? { snapshot: structuredClone(stored.snap), version: stored.version } : null;
  }

  async list(limit: number): Promise<TournamentSummaryRow[]> {
    const summaries: TournamentSummaryRow[] = [];
    // Iterate newest first (reverse order)
    for (let i = this.order.length - 1; i >= 0; i--) {
      const id = this.order[i];
      const { snap } = this.byId.get(id)!;
      summaries.push({
        id: snap.config.id,
        name: snap.config.name,
        format: snap.config.format,
        state: snap.state,
        ...(snap.config.timeControl.kind==='daily'?{daily:true}:{}),
        participantCount: snap.participants.length
      });
      if (summaries.length >= limit) break;
    }
    return summaries;
  }

  async listRecoverableIdsAfter(afterId: string | null, limit: number): Promise<string[]> {
    return [...this.byId.entries()]
      .filter(([id, stored]) => (
        stored.snap.state === 'running' ||
        (stored.snap.state === 'finished' &&
          ('withdrawalForfeits' in stored.snap || 'unconfirmedResults' in stored.snap))
      ) && (afterId === null || id > afterId))
      .map(([id]) => id)
      .sort()
      .slice(0, limit);
  }
}

export class InMemoryIdentityTokensRepository implements IdentityTokensRepository {
  private readonly byHash = new Map<string, IdentityTokenRow>();

  constructor(private readonly users: InMemoryUsersRepository) {}

  async create(token: NewIdentityToken): Promise<IdentityTokenRow> {
    const row: IdentityTokenRow = {
      tokenHash: token.tokenHash,
      userId: token.userId,
      kind: token.kind,
      createdAt: new Date(),
      expiresAt: token.expiresAt,
      usedAt: null,
    };
    this.byHash.set(row.tokenHash, row);
    return row;
  }

  async replaceActive(token: NewIdentityToken, at: Date): Promise<IdentityTokenRow> {
    for (const [hash, row] of this.byHash) {
      if (row.userId === token.userId && row.kind === token.kind && row.usedAt === null) {
        this.byHash.set(hash, { ...row, usedAt: at });
      }
    }
    return this.create(token);
  }

  async issuePasswordReset(token: Omit<NewIdentityToken, 'kind'>, at: Date): Promise<boolean> {
    if (!await this.users.findById(token.userId)) return false;
    for (const row of this.byHash.values()) {
      if (row.userId === token.userId && row.kind === 'password_reset' &&
          row.usedAt === null && row.expiresAt.getTime() > at.getTime()) return false;
    }
    const row = await this.create({ ...token, kind: 'password_reset' });
    this.byHash.set(row.tokenHash, { ...row, createdAt: at });
    return true;
  }

  async discardPasswordReset(tokenHash: string): Promise<void> {
    const row = this.byHash.get(tokenHash);
    if (row?.kind === 'password_reset' && row.usedAt === null) this.byHash.delete(tokenHash);
  }

  async replaceActiveEmailVerification(
    token: Omit<NewIdentityToken, 'kind'>,
    at: Date,
    reissueCutoff?: Date,
  ): Promise<IdentityTokenRow | null> {
    if (!this.users.emailIsUnverified(token.userId)) return null;
    if (reissueCutoff) {
      for (const row of this.byHash.values()) {
        if (
          row.userId === token.userId && row.kind === 'email_verify' && row.usedAt === null &&
          row.expiresAt.getTime() > at.getTime() && row.createdAt.getTime() > reissueCutoff.getTime()
        ) {
          return null;
        }
      }
    }
    // With a cutoff, earlier links stay valid (see the port); otherwise they are superseded.
    const row = reissueCutoff
      ? await this.create({ ...token, kind: 'email_verify' })
      : await this.replaceActive({ ...token, kind: 'email_verify' }, at);
    // Stamped with the caller's clock, as the Postgres adapter does, so the cutoff compares alike.
    const stamped = { ...row, createdAt: at };
    this.byHash.set(row.tokenHash, stamped);
    return stamped;
  }

  async consume(
    tokenHash: string,
    kind: IdentityTokenKind,
    at: Date,
  ): Promise<IdentityTokenRow | null> {
    const row = this.byHash.get(tokenHash);
    if (!row) return null;
    if (row.kind !== kind) return null;
    if (row.usedAt !== null) return null;
    if (row.expiresAt.getTime() <= at.getTime()) return null;
    
    // Simulate atomic update
    const consumed = { ...row, usedAt: at };
    this.byHash.set(tokenHash, consumed);
    return consumed;
  }

  async consumeEmailVerification(tokenHash: string, at: Date): Promise<IdentityTokenRow | null> {
    const row = this.byHash.get(tokenHash);
    if (!row) return null;
    if (!this.users.emailIsUnverified(row.userId)) return null;
    if (row.kind !== 'email_verify' || row.usedAt !== null || row.expiresAt.getTime() <= at.getTime()) {
      return null;
    }
    const consumed = { ...row, usedAt: at };
    this.byHash.set(tokenHash, consumed);
    this.users.markEmailVerifiedNow(consumed.userId, at);
    return consumed;
  }

  /** Login step-up codes, one per user. Kept apart from `byHash` because a used code is deleted. */
  private readonly stepUps = new Map<
    string,
    { tokenHash: string; expiresAt: Date; attempts: number; createdAt: Date }
  >();

  async issueLoginStepUp(code: LoginStepUpIssue, at: Date): Promise<boolean> {
    if (!code.eligible) return false;
    const current = this.stepUps.get(code.userId);
    if (current && current.expiresAt.getTime() > at.getTime()) {
      const exhausted = current.attempts >= code.maxAttempts;
      if (!exhausted || current.createdAt.getTime() > code.reissueCutoff.getTime()) return false;
    }
    this.stepUps.set(code.userId, {
      tokenHash: code.tokenHash,
      expiresAt: code.expiresAt,
      attempts: 0,
      createdAt: at,
    });
    return true;
  }

  async checkLoginStepUp(check: LoginStepUpCheck, at: Date): Promise<boolean> {
    const live = this.stepUps.get(check.userId);
    if (!check.checked || !live) return false;
    if (live.expiresAt.getTime() <= at.getTime() || live.attempts >= check.maxAttempts) return false;
    if (live.tokenHash === check.tokenHash) {
      this.stepUps.delete(check.userId);
      return true;
    }
    this.stepUps.set(check.userId, { ...live, attempts: live.attempts + 1 });
    return false;
  }

  async discardEmailVerification(tokenHash: string): Promise<void> {
    const row = this.byHash.get(tokenHash);
    if (row && row.kind === 'email_verify' && row.usedAt === null) this.byHash.delete(tokenHash);
  }

  async discardLoginStepUp(userId: string, tokenHash: string): Promise<void> {
    if (this.stepUps.get(userId)?.tokenHash === tokenHash) this.stepUps.delete(userId);
  }
}

import type {
  WebAuthnCredentialRow,
  NewWebAuthnCredential,
  WebAuthnCredentialsRepository,
  WebAuthnLoginChallengeRow,
  NewWebAuthnLoginChallenge,
  WebAuthnLoginChallengesRepository,
} from '@chess-platform/persistence';

export class InMemoryWebAuthnLoginChallengesRepository implements WebAuthnLoginChallengesRepository {
  private readonly byHash = new Map<string, WebAuthnLoginChallengeRow>();

  async upsert(challenge: NewWebAuthnLoginChallenge): Promise<void> {
    this.byHash.set(challenge.challengeHash, {
      ...challenge,
    });
  }

  async consume(challengeHash: string, at: Date): Promise<WebAuthnLoginChallengeRow | null> {
    const row = this.byHash.get(challengeHash);
    if (!row) return null;
    if (row.expiresAt.getTime() <= at.getTime()) {
      this.byHash.delete(challengeHash);
      return null;
    }
    this.byHash.delete(challengeHash);
    return row;
  }

  async cleanup(at: Date): Promise<void> {
    for (const [hash, row] of this.byHash.entries()) {
      if (row.expiresAt.getTime() <= at.getTime()) {
        this.byHash.delete(hash);
      }
    }
  }
}

export class InMemoryWebAuthnCredentialsRepository implements WebAuthnCredentialsRepository {
  private readonly byId = new Map<string, WebAuthnCredentialRow>();
  private readonly order: string[] = [];

  async create(credential: NewWebAuthnCredential): Promise<WebAuthnCredentialRow> {
    const row: WebAuthnCredentialRow = {
      id: credential.id,
      userId: credential.userId,
      publicKey: credential.publicKey,
      signCount: credential.signCount,
      transports: credential.transports,
      name: credential.name,
      createdAt: new Date(),
      lastUsedAt: null,
    };
    const key = credential.id.toString('hex');
    this.byId.set(key, row);
    this.order.push(key);
    return row;
  }

  async findByCredentialId(id: Buffer): Promise<WebAuthnCredentialRow | null> {
    return this.byId.get(id.toString('hex')) ?? null;
  }

  async listForUser(userId: string): Promise<WebAuthnCredentialRow[]> {
    return this.order
      .map(k => this.byId.get(k)!)
      .filter(c => c.userId === userId);
  }

  async updateSignCount(id: Buffer, signCount: number, at: Date): Promise<void> {
    const key = id.toString('hex');
    const row = this.byId.get(key);
    if (!row || (row.signCount !== 0 && signCount <= row.signCount)) {
      throw new Error('ConcurrentAssertionError');
    }
    this.byId.set(key, { ...row, signCount, lastUsedAt: at });
  }

  async delete(id: Buffer): Promise<void> {
    const key = id.toString('hex');
    this.byId.delete(key);
    const idx = this.order.indexOf(key);
    if (idx !== -1) this.order.splice(idx, 1);
  }

  async countForUser(userId: string): Promise<number> {
    return this.order
      .map(k => this.byId.get(k)!)
      .filter(c => c.userId === userId).length;
  }
}

/** A bundle of in-memory repositories plus the concrete audit repo for tests. */
import { InMemoryStudiesRepository } from '@chess-platform/studies';
import { CorePositionReader } from './studies/position-reader';

export interface InMemoryRepositories extends Repositories {
  /** Shared event log so local API and realtime authority can use one source of truth. */
  readonly events: InMemoryEventStore;
  readonly users: InMemoryUsersRepository;
  readonly sessions: InMemorySessionsRepository;
  readonly ratings: InMemoryRatingsRepository;
  readonly games: InMemoryGamesRepository;
  readonly seeks: InMemorySeeksRepository;
  readonly audit: InMemoryAuditRepository;
  readonly tournaments: InMemoryTournamentsRepository;
  readonly identityTokens: InMemoryIdentityTokensRepository;
  readonly webauthnLoginChallenges: InMemoryWebAuthnLoginChallengesRepository;
  readonly webauthnCredentials: InMemoryWebAuthnCredentialsRepository;
  readonly seekAcceptor: InMemorySeekAcceptor;
  readonly gameStarter: InMemoryGameStarter;
  readonly antiCheat: InMemoryAntiCheatReportRepository;
  readonly botReports: InMemoryBotBehaviorReportRepository;
  readonly studies: InMemoryStudiesRepository;
  readonly learning: InMemoryLearningRepository;
  readonly studyPartner: InMemoryStudyPartnerRepository;
  readonly playerReports: InMemoryPlayerReportsRepository;
  readonly mistakes: InMemoryMistakesRepository;
  readonly puzzleRatings: InMemoryPuzzleRatingsRepository;
  readonly notifications: InMemoryNotificationsRepository;
}

/** Construct a fresh set of in-memory repositories sharing a clock. */
export function createInMemoryRepositories(clock: Clock = systemClock): InMemoryRepositories {
  const users = new InMemoryUsersRepository(clock);
  const events = new InMemoryEventStore(() => clock.now());
  const ratings = new InMemoryRatingsRepository(clock);
  const games = new InMemoryGamesRepository({ events, ratings });
  const seeks = new InMemorySeeksRepository(clock, games, users, events);
  const audit = new InMemoryAuditRepository();
  // A transition and its audit row land together, as they do in one Postgres transaction.
  const playerReports = new InMemoryPlayerReportsRepository(({ transition: t, before, report }) => {
    void audit.record({
      actorId: t.actorId, action: `player_reports.${t.action}`, target: t.id, meta: playerReportAuditMeta(before, report),
      requestId: t.audit.requestId, traceId: t.audit.traceId, ip: t.audit.ip, userAgent: t.audit.userAgent, at: t.at.getTime(),
    });
  });

  return {
    events,
    users,
    sessions: new InMemorySessionsRepository(clock),
    ratings,
    games,
    seeks,
    audit,
    tournaments: new InMemoryTournamentsRepository(),
    identityTokens: new InMemoryIdentityTokensRepository(users),
    webauthnLoginChallenges: new InMemoryWebAuthnLoginChallengesRepository(),
    webauthnCredentials: new InMemoryWebAuthnCredentialsRepository(),
    seekAcceptor: new InMemorySeekAcceptor(seeks, events, games, clock),
    gameStarter: new InMemoryGameStarter(events, games),
    antiCheat: new InMemoryAntiCheatReportRepository(),
    botReports: new InMemoryBotBehaviorReportRepository(),
    studies: new InMemoryStudiesRepository(new CorePositionReader()),
    learning: new InMemoryLearningRepository(),
    studyPartner: new InMemoryStudyPartnerRepository(),
    playerReports,
    mistakes: new InMemoryMistakesRepository(),
    puzzleRatings: new InMemoryPuzzleRatingsRepository(),
    notifications: new InMemoryNotificationsRepository(),
  };
}
