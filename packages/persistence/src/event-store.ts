import { openingVacations, vacationBalance, type VacationBalance } from './vacation.js';
/**
 * @packageDocumentation
 * The durable event store: an append-only log of {@link GameEvent}s ordered by a
 * per-game append sequence `seq` (0-based), from which any game is reconstructed
 * exactly via `Game.fromEvents`. See docs/DATABASE.md §3.
 *
 * This module is dependency-free (no `pg`): it defines the {@link EventStore}
 * contract, an {@link InMemoryEventStore} for tests/dev, and the schema-evolution
 * upcaster registry. The Postgres implementation lives in `./pg/event-store`.
 */

import { isHumanGamePlayers, type GameEvent } from '@chess-platform/game';
import { ConcurrencyError, PersistenceError } from './errors';

/** Current event payload schema version written for new events. */
export const CURRENT_EVENT_VERSION = 1;

/** A single persisted event with its storage metadata. */
export interface StoredEvent {
  readonly gameId: string;
  readonly seq: number;
  readonly version: number;
  readonly event: GameEvent;
  readonly serverTs: number;
}

/** A corrupt row remains pending but must not block other committed endings. */
export type TerminalEventWork =
  | { readonly stored: StoredEvent }
  | { readonly gameId: string; readonly seq: number; readonly decodeError: string };

export type TerminalConsumer = 'bot-analysis' | 'anti-cheat-analysis';

export interface TerminalEventPosition {
  readonly gameId: string;
  readonly seq: number;
}

/** A fencing token changes on every claim, including recovery of an expired lease. */
export interface TerminalEventLease extends TerminalEventPosition {
  readonly consumer: TerminalConsumer;
  readonly token: string;
}

export interface ClaimedTerminalEvent {
  readonly work: TerminalEventWork;
  readonly lease: TerminalEventLease;
}

export interface TerminalEventFailure {
  readonly failures: number;
  readonly nextRetryAt: number;
}

/** Atomic one-item claims: no transaction/row lock survives the claim call. */
export interface TerminalEventInbox {
  claimAfter(consumer: TerminalConsumer, after: TerminalEventPosition | null): Promise<ClaimedTerminalEvent | undefined>;
  /** Reverse keyset sweep catches endings committed below a busy forward cursor. */
  claimBefore(consumer: TerminalConsumer, before: TerminalEventPosition): Promise<ClaimedTerminalEvent | undefined>;
  /** False means ownership expired or changed; callers must cancel consumption. */
  renew(lease: TerminalEventLease): Promise<boolean>;
  /** Only the current unexpired owner can complete or fail; stale/replayed calls are no-ops. */
  acknowledge(lease: TerminalEventLease): Promise<boolean>;
  fail(lease: TerminalEventLease): Promise<TerminalEventFailure | undefined>;
}

/** A game whose durable stream has started and has not emitted `GameEnded`. */
export interface ActiveGameRecord {
  readonly gameId: string;
  readonly players: {
    readonly white: string;
    readonly black: string;
  };
}

/**
 * Durable, append-only game event log. Implementations must:
 *  - reject an append whose `expectedSeq` != current head (optimistic concurrency);
 *  - require the very first stored event of a game to be `GameCreated`;
 *  - return events in ascending `seq` order from {@link load}/{@link loadSince}.
 */
export type DailyReply = {expected:string;reply:string;continuation?:string};

/** Advance only the matched branch after both moves commit, never after an ending. */
export function nextReply(events:readonly GameEvent[], continuation?:string):DailyReply[] {
  if(!continuation || events.length!==2 || !events.every(e=>e.type==='MovePlayed'))return [];
  const options=new Map<string,DailyReply>();
  for(const branch of continuation.split('|')){
    const [expected,reply,...tail]=branch.split(' ');
    if(!expected || !reply)throw new Error('Incomplete stored line');
    const line=options.get(expected)??{expected,reply};
    if(line.reply!==reply)throw new Error('Conflicting stored line');
    if(tail.length)line.continuation=[line.continuation,tail.join(' ')].filter(Boolean).join('|');
    options.set(expected,line);
  }
  return [...options.values()];
}
export type DailyEdit = DailyReply & {mode?:'add'|'remove'};

export function replyOptions(rows:DailyReply[]) {
  const first=rows[0];
  if(!first)return null;
  return rows.length===1 ? first : {...first, alternatives:rows.slice(1)};
}

export interface EventStore {
  /** Explicit opt-in. Returns the actual committed opening including any pauses. */
  appendDailyPairing?(gameId:string,opening:readonly GameEvent[],signal?:AbortSignal):Promise<{events:GameEvent[];seq:number}>;
  vacation?(userId:string,at:number,activate?:boolean):Promise<VacationBalance>;
  manageReply?(gameId: string, head: number, owner: string, ply: number,
    change?: DailyEdit | null): Promise<(DailyReply & {alternatives?:DailyReply[]}) | null>;
  /**
   * Append `events` after `expectedSeq` (the caller's last known head; `-1` for a
   * brand-new game). Atomic. Returns the new head seq. Throws {@link ConcurrencyError}
   * if the head has moved.
   */
  append(gameId: string, expectedSeq: number, events: readonly GameEvent[], signal?: AbortSignal): Promise<number>;
  /** Full ordered log for a game (feed straight into `Game.fromEvents`). */
  load(gameId: string, signal?: AbortSignal): Promise<StoredEvent[]>;
  /** Events with `seq > afterSeq` (resume / spectator catch-up). */
  loadSince(gameId: string, afterSeq: number): Promise<StoredEvent[]>;
  /** Whether any events exist for a game. */
  exists(gameId: string, signal?: AbortSignal): Promise<boolean>;
  /** Active games in which `userId` occupies either seat, derived from the durable event log. */
  findActiveGamesByPlayer(userId: string): Promise<ActiveGameRecord[]>;
  /**
   * Acquire the per-player coordination lock shared with human-game creation.
   *
   * Assistance delivery holds this lock from its final eligibility check until the HTTP response
   * is committed, closing the last check/write race. The returned release function is idempotent.
   */
  acquirePlayerLock(userId: string): Promise<() => Promise<void>>;
}

/** Human participants whose game creation must coordinate with assistance delivery. */
export function humanGamePlayerIds(events: readonly GameEvent[]): readonly string[] {
  const created = events[0];
  if (
    created?.type !== 'GameCreated'
    || !isHumanGamePlayers(created.players)
  ) {
    return [];
  }
  return [...new Set([created.players.white, created.players.black])].sort();
}

// --- Schema evolution (upcasters) -----------------------------------------

/** Maps a stored payload written at some version to the current in-memory shape. */
export type Upcaster = (payload: unknown) => GameEvent;

const upcasters = new Map<string, Upcaster>();

const key = (type: string, version: number): string => `${type}@${version}`;

/** Register an upcaster for a legacy `(type, version)` payload. */
export function registerUpcaster(type: string, version: number, fn: Upcaster): void {
  upcasters.set(key(type, version), fn);
}

/**
 * Normalize a stored payload to the current {@link GameEvent} shape. Rows at
 * {@link CURRENT_EVENT_VERSION} pass through as-is; older versions require a
 * registered upcaster.
 */
export function upcast(type: string, version: number, payload: unknown): GameEvent {
  const fn = upcasters.get(key(type, version));
  if (fn) return fn(payload);
  if (version === CURRENT_EVENT_VERSION) return payload as GameEvent;
  throw new PersistenceError(`no upcaster registered for event ${key(type, version)}`);
}

// --- In-memory implementation ---------------------------------------------

/** Deterministic, process-local {@link EventStore} for tests and local dev. */
export class InMemoryEventStore implements EventStore {
  private readonly balances=new Map<string,VacationBalance>();
  async vacation(userId:string,at:number,activate=false){
    const value=vacationBalance(this.balances.get(userId),at,activate);
    if(activate)this.balances.set(userId,value);
    return {...value};
  }
  currentWindows(){
    return new Map(Array.from(this.balances,([id,v])=>[id,v.until]));
  }
  private readonly replies=new Map<string,{owner:string;ply:number;lines:Map<string,DailyReply>}>();

  private lookup(gameId:string, ply:number, owner:string, move?:string) {
    const row=this.replies.get(gameId);
    if(!row || row.ply!==ply || row.owner!==owner)return null;
    const expected=move??[...row.lines.keys()].sort()[0];
    if(!expected)return null;
    const reply=row.lines.get(expected);
    return reply ? {...reply} : null;
  }

  async readReply(gameId:string, ply:number, owner:string, move?:string) {
    return this.lookup(gameId,ply,owner,move);
  }

  async manageReply(gameId:string, head:number, owner:string, ply:number, change?:DailyEdit|null) {
    const actual=(this.logs.get(gameId)?.length??0)-1;
    if(head!==actual)throw new ConcurrencyError(gameId,head,actual);
    const row=this.replies.get(gameId);
    const lines=row?.owner===owner && row.ply===ply ? row.lines : new Map<string,DailyReply>();
    if(change===null || (change && !change.mode))lines.clear();
    if(change?.mode==='remove')lines.delete(change.expected);
    else if(change)lines.set(change.expected,{expected:change.expected,reply:change.reply,
      ...(change.continuation?{continuation:change.continuation}:{})});
    if(lines.size)this.replies.set(gameId,{owner,ply,lines});
    else if(row?.owner===owner)this.replies.delete(gameId);
    return replyOptions([...lines.keys()].sort().map(expected=>({...lines.get(expected)!})));
  }
  private readonly logs = new Map<string, StoredEvent[]>();
  private readonly playerLocks = new Map<string, PlayerMutex>();

  /** `now` is injectable so tests can assert deterministic timestamps. */
  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Serialize human game creation with assistance delivery in the process-local implementation. */
  async appendDailyPairing(gameId:string,opening:readonly GameEvent[],signal?:AbortSignal){
    const events:GameEvent[]=[];
    const seq=await this.append(gameId,-1,opening,signal,undefined,events);
    return {events,seq};
  }

  async append(gameId: string, expectedSeq: number, events: readonly GameEvent[], _signal?:AbortSignal,
    guard?:{move?:string;ply:number;owner:string;expected:string;reply:string},opening?:GameEvent[]): Promise<number> {
    const releases: Array<() => Promise<void>> = [];
    try {
      if (expectedSeq === -1) {
        for (const playerId of humanGamePlayerIds(events)) {
          releases.push(await this.acquirePlayerLock(playerId));
        }
        if(opening){
          events=openingVacations(events,this.currentWindows());
          opening.push(...events);
        }
      }
      const log = this.logs.get(gameId) ?? [];
      const head = log.length - 1;
      let next:DailyReply[]=[];
      if(guard){
        const pair=this.lookup(gameId,guard.ply,guard.owner,guard.move);
        next=nextReply(events,pair?.continuation);
        if((pair?.expected??'')!==guard.expected || (pair?.reply??'')!==guard.reply){
          throw new ConcurrencyError(gameId,expectedSeq);
        }
      }
      if (head !== expectedSeq) throw new ConcurrencyError(gameId, expectedSeq, head);
      if (events.length === 0) return head;
      if (head === -1 && events[0]!.type !== 'GameCreated') {
        throw new PersistenceError('first stored event must be GameCreated');
      }
      const ts = this.now();
      for (const event of events) {
        log.push({
          gameId,
          seq: log.length,
          version: CURRENT_EVENT_VERSION,
          event: structuredClone(event),
          serverTs: ts,
        });
      }
      this.logs.set(gameId, log);
      if(events.some(e=>e.type==='MovePlayed'||e.type==='GameEnded'))this.replies.delete(gameId);
      if(guard && next.length)this.replies.set(gameId,{owner:guard.owner,ply:guard.ply+2,lines:new Map(next.map(line=>[line.expected,line]))});
      return log.length - 1;
    } finally {
      for (const release of releases.reverse()) await release();
    }
  }

  load(gameId: string): Promise<StoredEvent[]> {
    return Promise.resolve((this.logs.get(gameId) ?? []).map((e) => ({ ...e })));
  }

  loadSince(gameId: string, afterSeq: number): Promise<StoredEvent[]> {
    return Promise.resolve(
      (this.logs.get(gameId) ?? []).filter((e) => e.seq > afterSeq).map((e) => ({ ...e })),
    );
  }

  exists(gameId: string): Promise<boolean> {
    return Promise.resolve((this.logs.get(gameId)?.length ?? 0) > 0);
  }

  /** Return games with a creation event but no durable ending event for this player. */
  findActiveGamesByPlayer(userId: string): Promise<ActiveGameRecord[]> {
    const active: ActiveGameRecord[] = [];
    for (const [gameId, log] of this.logs) {
      const created = log[0]?.event;
      if (created?.type !== 'GameCreated') continue;
      if (created.players.white !== userId && created.players.black !== userId) continue;
      if (log.some(({ event }) => event.type === 'GameEnded')) continue;
      active.push({ gameId, players: { ...created.players } });
    }
    return Promise.resolve(active);
  }

  /** Acquire an idempotently releasable player mutex shared with human-game creation. */
  acquirePlayerLock(userId: string): Promise<() => Promise<void>> {
    let lock = this.playerLocks.get(userId);
    if (!lock) {
      lock = new PlayerMutex();
      this.playerLocks.set(userId, lock);
    }
    return lock.acquire().then((release) => async () => {
      await release();
      if (lock.idle && this.playerLocks.get(userId) === lock) this.playerLocks.delete(userId);
    });
  }

  /** Test/local-dev transaction compensation used by the in-memory seek acceptor. */
  _removeGame(gameId: string): void {
    this.logs.delete(gameId);
  }
}

/** FIFO mutex used by the deterministic in-memory implementation. */
class PlayerMutex {
  private locked = false;
  private readonly waiters: Array<() => void> = [];

  get idle(): boolean {
    return !this.locked && this.waiters.length === 0;
  }

  /** Queue contenders in arrival order and transfer ownership only on release. */
  acquire(): Promise<() => Promise<void>> {
    return new Promise((resolve) => {
      const grant = (): void => {
        this.locked = true;
        let released = false;
        resolve(async () => {
          if (released) return;
          released = true;
          const next = this.waiters.shift();
          if (next) next();
          else this.locked = false;
        });
      };
      if (this.locked) this.waiters.push(grant);
      else grant();
    });
  }
}
