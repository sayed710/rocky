import { vacationBalance, openingVacations } from '../vacation.js';
/**
 * @packageDocumentation
 * Postgres-backed {@link EventStore}. Appends are transactional and rely on the
 * `(game_id, seq)` primary key for optimistic concurrency: a losing race becomes
 * a unique-violation surfaced as {@link ConcurrencyError}.
 */

import { Pool, type PoolClient } from 'pg';
import { abortableQuery, borrowClient } from './abortable-client';
import type { GameEvent } from '@chess-platform/game';
import {
  replyOptions, nextReply, type DailyReply, type DailyEdit,
  CURRENT_EVENT_VERSION,
  upcast,
  type EventStore,
  type ActiveGameRecord,
  type StoredEvent,
  humanGamePlayerIds,
} from '../event-store';
import { ConcurrencyError, PersistenceError, PlayerLockUnavailableError } from '../errors';

interface EventRow {
  game_id: string;
  seq: number;
  type: string;
  event_version: number;
  payload: unknown;
  server_ts: Date;
}

interface ActiveGameRow {
  game_id: string;
  event_version: number;
  payload: unknown;
}

const UNIQUE_VIOLATION = '23505';
const LOCK_NOT_AVAILABLE = '55P03';
const TOO_MANY_CONNECTIONS = '53300';

/** A short advisory-lock wait expired; the caller must retry after rolling back its transaction. */
export class PlayerLockBusyError extends PersistenceError {}

/** Never let game-creation waiters monopolize the query pool; report exhausted retries as temporary unavailability. */
export async function retryPlayerLockContention<T>(operation: () => Promise<T>, maxWaitMs = 60_000, signal?: AbortSignal): Promise<T> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof PlayerLockBusyError)) throw error;
      if (Date.now() >= deadline) throw new PlayerLockUnavailableError();
      // Desynchronize overlapping game-creation retries after the short PostgreSQL lock timeout.
      await new Promise<void>((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 20)));
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === UNIQUE_VIOLATION;
}

function toStored(row: EventRow): StoredEvent {
  return {
    gameId: row.game_id,
    seq: Number(row.seq),
    version: Number(row.event_version),
    event: upcast(row.type, Number(row.event_version), row.payload),
    serverTs: row.server_ts.getTime(),
  };
}

export class PostgresEventStore implements EventStore {
  async vacation(userId:string,at:number,activate=false){
    return retryPlayerLockContention(()=>this.updateBalance(userId,at,activate),3000);
  }

  private async updateBalance(userId:string,at:number,activate:boolean){
    const client=await this.pool.connect();
    let discarded=false;
    try{
      await client.query('BEGIN');
      if(activate)await lockPlayers(client,[userId]);
      const {rows:[row]}=await client.query<{days:number;next_at:string;until_ms:string}>(
        'SELECT days,next_at,until_ms FROM daily_vacation_balance WHERE user_id=$1',[userId]);
      const value=vacationBalance(row&&{days:row.days,nextAt:Number(row.next_at),until:Number(row.until_ms)},at,activate);
      if(activate)await client.query(
        `INSERT INTO daily_vacation_balance(user_id,days,next_at,until_ms) VALUES ($1,$2,$3,$4)
         ON CONFLICT(user_id) DO UPDATE SET days=excluded.days,next_at=excluded.next_at,until_ms=excluded.until_ms`,
        [userId,value.days,value.nextAt,value.until]);
      await client.query('COMMIT');
      return value;
    }catch(error){
      try{await client.query('ROLLBACK');}catch{discarded=true;client.release(true);throw error;}
      throw error;
    }finally{if(!discarded)client.release();}
  }

  private playerLockPool: Pool | null = null;
  private playerLockPoolClosing: Promise<void> | null = null;

  /** Use the normal query pool for events and create a separate pool for delivery locks. */
  constructor(private readonly pool: Pool) {}

  /** Close the independent advisory-lock pool after all request handlers have drained. */
  async closePlayerLocks(): Promise<void> {
    if (!this.playerLockPoolClosing) {
      this.playerLockPoolClosing = this.playerLockPool?.end() ?? Promise.resolve();
    }
    await this.playerLockPoolClosing;
  }

  /** Lock holders must never consume the query pool needed by eligibility and handler reads. */
  private lockPool(): Pool {
    if (this.playerLockPoolClosing) throw new PersistenceError('player lock pool is closed');
    if (!this.playerLockPool) {
      this.playerLockPool = new Pool({
        ...this.pool.options,
        // pg deliberately makes this option non-enumerable, so object spread alone drops it.
        password: this.pool.options.password,
        // Follow configured query capacity, while retaining enough slots for ordinary concurrency.
        max: Math.max(10, this.pool.options.max ?? 10),
        connectionTimeoutMillis: 10_000,
        statement_timeout: 30_000,
      });
    }
    return this.playerLockPool;
  }

  /** Read the current sequence inside the append transaction. */
  private async headSeq(client: PoolClient, gameId: string): Promise<number> {
    const res = await client.query<{ head: string }>(
      'SELECT COALESCE(MAX(seq), -1)::text AS head FROM game_events WHERE game_id = $1',
      [gameId],
    );
    return parseInt(res.rows[0]!.head, 10);
  }

  /** Serialize private edits with the daily move that consumes them. */
  async manageReply(gameId: string, head: number, owner: string, ply: number,
    change?: DailyEdit | null) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rocky:daily-reply:' || $1::text, 0::bigint))`, [gameId]);
      const actual = await this.headSeq(client, gameId);
      if (actual !== head) throw new ConcurrencyError(gameId, head, actual);
      if (change === null || (change && !change.mode)) {
        await client.query('DELETE FROM daily_replies WHERE game_id=$1 AND owner_id=$2', [gameId, owner]);
      }
      if(change?.mode==='remove') {
        await client.query('DELETE FROM daily_replies WHERE game_id=$1 AND owner_id=$2 AND ply=$3 AND expected=$4',
          [gameId,owner,ply,change.expected]);
      } else if (change) {
        await client.query(
          `INSERT INTO daily_replies(game_id, owner_id, ply, expected, reply, continuation) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (game_id,expected) DO UPDATE SET owner_id=$2, ply=$3, reply=$5, continuation=$6`,
          [gameId, owner, ply, change.expected, change.reply, change.continuation??'']);
      }
      const result = await client.query<Required<DailyReply>>(
        'SELECT expected, reply, continuation FROM daily_replies WHERE game_id=$1 AND owner_id=$2 AND ply=$3 ORDER BY expected COLLATE "C"',
        [gameId, owner, ply]);
      await client.query('COMMIT');
      return replyOptions(result.rows.map(row=>row.continuation?row:{expected:row.expected,reply:row.reply}));
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async readReply(gameId:string, ply:number, owner:string, move?:string) {
    const result = await this.pool.query<{expected:string; reply:string}>(
      'SELECT expected, reply FROM daily_replies WHERE game_id=$1 AND ply=$2 AND owner_id=$3 AND ($4::text IS NULL OR expected=$4) ORDER BY expected COLLATE "C" LIMIT 1',
      [gameId, ply, owner, move??null]);
    return result.rows[0] ?? null;
  }

  async appendDailyPairing(gameId:string,opening:readonly GameEvent[],signal?:AbortSignal){
    return retryPlayerLockContention(async()=>{
      const events:GameEvent[]=[];
      const seq=await this.appendOnce(gameId,-1,opening,signal,undefined,events);
      return {events,seq};
    },60_000,signal);
  }

  async append(gameId: string, expectedSeq: number, events: readonly GameEvent[], signal?: AbortSignal,
    guard?: {move?:string;ply:number; owner:string; expected:string; reply:string}) {
    return retryPlayerLockContention(() => this.appendOnce(gameId, expectedSeq, events, signal, guard), 60_000, signal);
  }

  /** Retryable single transaction; a lock-contention retry must restart the whole append. */
  private async appendOnce(gameId: string, expectedSeq: number, events: readonly GameEvent[], signal?: AbortSignal,
    guard?: {move?:string;ply:number; owner:string; expected:string; reply:string},opening?:GameEvent[]): Promise<number> {
    signal?.throwIfAborted();
    if (events.length === 0) return expectedSeq;
    const borrowed = await borrowClient(this.pool, signal);
    const { client } = borrowed;
    let committed = false;
    try {
      await client.query('BEGIN');
      if (expectedSeq === -1) {
        await lockGameCreationPlayers(client, events);
        // Tournament pairings append directly, bypassing seek acceptance.
        const first=events[0];
        if(opening && first?.type==='GameCreated' && first.timeControl.kind==='daily' && first.variant==='standard' &&
           events.length===1 && humanGamePlayerIds(events).length===2){
          events=await inheritDailyWindow(client,events,first.players.white,first.players.black,first.at);
        }
        opening?.push(...events);
      }
      if (guard || events.some(event=>event.type==='GameEnded')) {
        await client.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rocky:daily-reply:' || $1::text, 0::bigint))`, [gameId]);
      }
      let options:DailyReply[]=[];
      if (guard) {
        // Serialize with edits. A cancellation between lookup and append must
        // never allow an obsolete reply to be played on behalf of its author.
        const row = await client.query<Required<DailyReply>>(
          'SELECT expected,reply,continuation FROM daily_replies WHERE game_id=$1 AND ply=$2 AND owner_id=$3 AND ($4::text IS NULL OR expected=$4) ORDER BY expected COLLATE "C" LIMIT 1',
          [gameId,guard.ply,guard.owner,guard.move??null]);
        options=nextReply(events,row.rows[0]?.continuation);
        if ((row.rows[0]?.expected ?? '') !== guard.expected || (row.rows[0]?.reply ?? '') !== guard.reply) {
          throw new ConcurrencyError(gameId,expectedSeq);
        }
      }
      const head = await this.headSeq(client, gameId);
      if (head !== expectedSeq) throw new ConcurrencyError(gameId, expectedSeq, head);
      if (head === -1 && events[0]!.type !== 'GameCreated') {
        throw new PersistenceError('first stored event must be GameCreated');
      }
      let seq = head;
      for (const event of events) {
        signal?.throwIfAborted();
        seq += 1;
        await client.query(
          `INSERT INTO game_events (game_id, seq, type, event_version, payload)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [gameId, seq, event.type, CURRENT_EVENT_VERSION, JSON.stringify(event)],
        );
      }
      // The move trigger removed the previous position's options. Install only
      // the matching continuation inside the same transaction.
      if(guard)for(const next of options){
        await client.query(
          'INSERT INTO daily_replies(game_id,owner_id,ply,expected,reply,continuation) VALUES ($1,$2,$3,$4,$5,$6)',
          [gameId,guard.owner,guard.ply+2,next.expected,next.reply,next.continuation??'']);
      }
      signal?.throwIfAborted();
      await client.query('COMMIT');
      committed = true;
      return seq;
    } catch (err) {
      if (!committed && !signal?.aborted) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* ignore rollback failure */
        }
      }
      if (isUniqueViolation(err)) throw new ConcurrencyError(gameId, expectedSeq);
      throw err;
    } finally {
      borrowed.release();
    }
  }

  async load(gameId: string, signal?: AbortSignal): Promise<StoredEvent[]> {
    const res = await abortableQuery<EventRow>(this.pool, signal,
      `SELECT game_id, seq, type, event_version, payload, server_ts
       FROM game_events WHERE game_id = $1 ORDER BY seq ASC`,
      [gameId],
    );
    return res.rows.map(toStored);
  }

  async loadSince(gameId: string, afterSeq: number, signal?: AbortSignal): Promise<StoredEvent[]> {
    const res = await abortableQuery<EventRow>(
      this.pool,
      signal,
      `SELECT game_id, seq, type, event_version, payload, server_ts
       FROM game_events WHERE game_id = $1 AND seq > $2 ORDER BY seq ASC`,
      [gameId, afterSeq],
    );
    return res.rows.map(toStored);
  }

  async head(gameId: string, signal?: AbortSignal): Promise<number> {
    const res = await abortableQuery<{ head: string }>(
      this.pool,
      signal,
      'SELECT COALESCE(MAX(seq), -1)::text AS head FROM game_events WHERE game_id = $1',
      [gameId],
    );
    return parseInt(res.rows[0]!.head, 10);
  }

  async heads(gameIds: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, number>> {
    signal?.throwIfAborted();
    if (gameIds.length === 0) return new Map();
    const res = await abortableQuery<{ game_id: string; head: string | null }>(
      this.pool,
      signal,
      'SELECT g.id::text AS game_id, (SELECT MAX(e.seq) FROM game_events e WHERE e.game_id = g.id) AS head FROM unnest($1::uuid[]) AS g(id)',
      [gameIds],
    );
    // PostgreSQL returns the canonical lowercase UUID text; key results by the ids the caller passed.
    const byCanonical = new Map<string, number>();
    for (const row of res.rows) {
      byCanonical.set(row.game_id, row.head === null || row.head === undefined ? -1 : Number(row.head));
    }
    const map = new Map<string, number>();
    for (const gameId of gameIds) {
      map.set(gameId, byCanonical.get(gameId.toLowerCase()) ?? -1);
    }
    return map;
  }

  async exists(gameId: string, signal?: AbortSignal): Promise<boolean> {
    const res = await abortableQuery(this.pool, signal,
      'SELECT 1 FROM game_events WHERE game_id = $1 LIMIT 1',
      [gameId],
    );
    return res.rowCount !== null && res.rowCount > 0;
  }

  /** Read active participation from durable creation and ending events, not projections. */
  findActiveGamesByPlayer(userId: string): Promise<ActiveGameRecord[]> {
    return activeGamesOf(this.pool, userId);
  }

  /** Hold a session advisory lock through response commitment without occupying the query pool or pinning waiting clients. */
  async acquirePlayerLock(userId: string): Promise<() => Promise<void>> {
    const deadline = Date.now() + 60_000;
    let backoffMs = 10;
    for (;;) {
      let client: PoolClient;
      let releasedClient = false;
      try {
        client = await this.lockPool().connect();
      } catch (error) {
        if (
          (error instanceof Error && error.message.includes('timeout exceeded when trying to connect'))
          || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === TOO_MANY_CONNECTIONS)
        ) {
          throw new PlayerLockUnavailableError();
        }
        throw error;
      }
      try {
        const result = await client.query<{ locked: boolean }>(
          `SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('rocky:active-human-game:' || $1::text, 0::bigint)) AS locked`,
          [userId],
        );
        if (result.rows[0]?.locked) {
          let released = false;
          return async () => {
            if (released) return;
            released = true;
            try {
              await client.query(
                `SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('rocky:active-human-game:' || $1::text, 0::bigint))`,
                [userId],
              );
              client.release();
            } catch (error) {
              client.release(error instanceof Error ? error : new Error('failed to release player lock'));
            }
          };
        }
        releasedClient = true;
        client.release();
      } catch (error) {
        if (!releasedClient) client.release(error instanceof Error ? error : new Error('failed to acquire player lock'));
        throw error;
      }
      // A waiter must not pin a lock-pool client while another request performs slow work.
      if (Date.now() >= deadline) throw new PlayerLockUnavailableError();
      // Desynchronize a burst of same-player requests so they do not all poll together.
      const jitterMs = Math.floor(backoffMs * (0.75 + Math.random() * 0.5));
      await new Promise<void>((resolve) => setTimeout(resolve, jitterMs));
      backoffMs = Math.min(250, backoffMs * 2);
    }
  }
}

export async function activeGamesOf(db: Pick<PoolClient, 'query'>, userId: string): Promise<ActiveGameRecord[]> {
  const res = await db.query<ActiveGameRow>(
    `SELECT created.game_id, created.event_version, created.payload
     FROM game_events AS created
     WHERE created.seq = 0
       AND created.type = 'GameCreated'
       AND (
         created.payload->'players' @> jsonb_build_object('white', $1::text)
         OR created.payload->'players' @> jsonb_build_object('black', $1::text)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM game_events AS ended
         WHERE ended.game_id = created.game_id
           AND ended.type = 'GameEnded'
       )
     ORDER BY created.server_ts DESC, created.game_id DESC`,
    [userId],
  );
  return res.rows.map((row) => {
    const event = upcast('GameCreated', Number(row.event_version), row.payload);
    if (event.type !== 'GameCreated') {
      throw new PersistenceError(`game ${row.game_id} starts with a non-GameCreated payload`);
    }
    return { gameId: row.game_id, players: { ...event.players } };
  });
}

/** Serialize human-game creation against assistance response commitment for both participants. */
export async function lockGameCreationPlayers(
  client: PoolClient,
  events: readonly GameEvent[],
): Promise<void> {
  await lockPlayers(client,humanGamePlayerIds(events));
}

export async function lockPlayers(client:PoolClient,players:readonly string[]){

  if (players.length === 0) return;
  await client.query("SET LOCAL lock_timeout = '500ms'");
  for (const playerId of players) {
    try {
      await client.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('rocky:active-human-game:' || $1::text, 0::bigint))`,
        [playerId],
      );
    } catch (error) {
      // PostgreSQL aborts the transaction on timeout; each caller rolls it back before retrying.
      if (typeof error === 'object' && error !== null && (error as { code?: string }).code === LOCK_NOT_AVAILABLE) {
        throw new PlayerLockBusyError('player lock contention');
      }
      throw error;
    }
  }
  // Later writes in this transaction should not inherit the short advisory-lock timeout.
  await client.query('SET LOCAL lock_timeout = DEFAULT');
}

export async function inheritDailyWindow(client:PoolClient,events:readonly GameEvent[],white:string,black:string,at:number){
  const {rows}=await client.query<{user_id:string;until_ms:string}>(
    'SELECT user_id,until_ms FROM daily_vacation_balance WHERE user_id IN ($1,$2) AND until_ms>$3',
    [white,black,at]);
  return openingVacations(events,new Map(rows.map(row=>[row.user_id,Number(row.until_ms)])));
}
