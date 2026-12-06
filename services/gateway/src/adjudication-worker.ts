/**
 * @packageDocumentation
 * Durable adjudication worker (Issue #124, ADR-0175).
 *
 * An accepted adjudication is a durable obligation (`game_adjudications`, ADR-0174): the command is
 * suspended behind `AdjudicationStarted` until a proof settles it. This worker is the executor. Each
 * pass it
 *
 * 1. reads proving operations nobody holds a live lease on and claims each (one claim intent per
 *    attempt, reused once when the reply is uncertain, so a lost reply recovers the committed lease);
 * 2. runs the proof in bounded slices outside every transaction, yielding between slices and renewing
 *    the lease before it can lapse; a proof that exhausts its resource limit settles as unresolved,
 *    which never declares a dead position;
 * 3. settles with the claim, at the instant a retained evaluation already fixed or else now, retrying
 *    an uncertain settlement with the same grant;
 * 4. releases every current stop whose settlement is published (observed-release-v1), with a request
 *    id derived from the stop so racing or retried releases collapse into one.
 *
 * Correctness lives in the database fence and the store, never here: two workers on two replicas may
 * race for one operation and only the live claim can settle; a worker that dies mid-proof leaves an
 * expired lease the next pass reclaims at a higher generation. Nothing constructs this worker unless
 * the operator enables adjudication (off by default; rollout is on HOLD in Issue #124).
 */

import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { JobStepResult } from '@chess-platform/game';
import { ADJUDICATION_ACTOR, AuthorityError, CommandOutcomeUnknownError } from '@chess-platform/realtime-gateway';
import type { Counter, Logger } from '@chess-platform/api';
import {
  AdjudicationClaimExpiredError,
  AdjudicationConflictError,
  PgAdjudicationStore,
  type AdjudicationClaimGrant,
  type AdjudicationReleaseReceipt,
  type AdjudicationSettlementReceipt,
  type ClaimAdjudicationParams,
  type ClaimIntent,
  type RenewAdjudicationParams,
  type SettleAdjudicationParams,
} from '@chess-platform/persistence/pg';
import { routedExpiry, type RoutedExpiryOptions } from './deadline-expiry.js';

/** Exactly what the worker uses of `PgAdjudicationStore`. */
export interface AdjudicationWorkStore {
  listClaimableAdjudications(limit: number): Promise<Array<{ gameId: string; operationId: string; generation: string }>>;
  listReleasableStops(limit: number, minAgeMs: number, excludeGameIds: readonly string[]): Promise<Array<{ gameId: string; stopOperationId: string }>>;
  claimAdjudication(params: ClaimAdjudicationParams): Promise<AdjudicationClaimGrant>;
  renewAdjudication(params: RenewAdjudicationParams): Promise<AdjudicationClaimGrant>;
  createProofJob(gameId: string, operationId: string, signal?: AbortSignal): Promise<string>;
  stepProofJob(operationId: string, totalWorkBudget: number, shouldYield?: () => boolean): JobStepResult;
  escalateProofJob(operationId: string): boolean;
  concludeUnresolvedProofJob(operationId: string): JobStepResult;
  retainedResolutionAt(gameId: string, operationId: string): number | undefined;
  settleAdjudication(params: SettleAdjudicationParams): Promise<AdjudicationSettlementReceipt>;
  cancelProofJob(operationId: string): void;
  evictProofJob(operationId: string): boolean;
  releaseClocks(params: { gameId: string; releaseRequestId: string; at: number; expectedStopOperationId?: string }): Promise<AdjudicationReleaseReceipt>;
  releaseClocksForWorker?(params: { gameId: string; releaseRequestId: string; at: number; expectedStopOperationId?: string }): Promise<AdjudicationReleaseReceipt>;
}

/** What changed in a game's durable log, so the owner can reload and publish it. */
export type AdjudicationChange =
  | { readonly kind: 'settled'; readonly gameId: string; readonly receipt: AdjudicationSettlementReceipt }
  | { readonly kind: 'released'; readonly gameId: string; readonly receipt: AdjudicationReleaseReceipt };

export interface AdjudicationWorkerOptions {
  readonly store: AdjudicationWorkStore;
  /** This process's executor identity (a UUID), recorded with every claim it takes. */
  readonly executorId: string;
  /**
   * Notify the game's owner of a durable change, so it folds the log into its copy and broadcasts
   * promptly. A failed notice is retried with backoff on later passes while this process runs, and a stop is not
   * released while its game has one outstanding. Delivery does not depend on it: an owner whose copy
   * shows a game proving or stopped re-reads the log on its own (ADR-0176).
   *
   * The callback should honor AbortSignal. Its idempotent durable notice may be retried after timeout.
   */
  readonly publish: (change: AdjudicationChange, signal: AbortSignal) => Promise<void>;
  /** Lease length per claim and renewal (default 30 s; minimum 2 ms). */
  readonly leaseMs?: number;
  /** Proof work per slice; the loop yields to other work between slices (default 2 000). */
  readonly sliceBudget?: number;
  /**
   * Proof time one operation gets per pass (default 200 ms). An unfinished proof keeps its claim and
   * resumes on the next pass after every other operation's turn, so one long proof cannot hold up
   * the other games.
   */
  readonly proofSliceMs?: number;
  /**
   * Operations worked on at once within a pass (default 4). Proof work still runs on one thread;
   * this overlaps database round trips across games while proof slices cooperatively yield to
   * the event loop.
   */
  readonly concurrency?: number;
  /**
   * Maximum held proof claims permitted concurrently on this worker (default 8, max 100).
   */
  readonly maxHeldProofs?: number;
  /** Monotonic milliseconds for proof slices, lease deadlines, and publication backoff (default `performance.now`). */
  readonly monotonic?: () => number;
  /** Delay between passes once nothing more is waiting (default 250 ms). */
  readonly pollMs?: number;
  /** Operations and stops read per pass (default 20). */
  readonly pageSize?: number;
  /** Ceiling for the delay after consecutive failed passes (default 30 s). */
  readonly maxBackoffMs?: number;
  /**
   * The release sweep takes a stop only once its settlement is this old (default 1 s), so the replica
   * that settled it publishes first even when another replica's worker sees it. The settling worker
   * itself does not wait: it releases right after its notice is delivered.
   */
  readonly releaseGraceMs?: number;
  /** Maximum wait for a newly started per-game publication drain before detaching (default 1 s). */
  readonly publishWaitMs?: number;

  readonly newIntent?: () => ClaimIntent;
  readonly now?: () => number;
  readonly logger?: Logger;
  readonly settledCounter?: Counter;
  readonly releasedCounter?: Counter;
  readonly failuresCounter?: Counter;
}

export interface AdjudicationPass {
  readonly settled: number;
  readonly released: number;
  readonly skipped: number;
  readonly failed: number;
  /** Proofs claimed by this worker that need more time; they resume next pass. */
  readonly pending: number;
  /** A page was full, or a proof is pending, so more work is waiting. */
  readonly more: boolean;
}

const MAX_CONTROLLER_CAPACITY = 100;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_HELD_PROOFS = 8;
/** Bounded extra wait after `stop()` aborts an active publication before detaching from an abort-ignoring publisher. */
const PUBLISH_SHUTDOWN_GRACE_MS = 150;

interface PendingJobLoad {
  readonly controller: AbortController;
  readonly cancelWait: () => void;
  settled: boolean;
}

type LoadOutcome =
  | { readonly ok: true; readonly createdId: string }
  | { readonly ok: false; readonly error: unknown };

interface InFlightJob {
  readonly gameId: string;
  readonly operationId: string;
  grant: AdjudicationClaimGrant;
  deadlineMono: number;
  jobInitialized: boolean;
  renewing?: Promise<AdjudicationClaimGrant>;
  renewalAttempts?: number;
  nextRenewalAtMono?: number;
  load?: PendingJobLoad;
}

interface GameNoticeQueue {
  readonly items: AdjudicationChange[];
  drainer?: Promise<boolean>;
  retryAtMono?: number;
  retryCount?: number;
}

/** The release request id for a stop: one per stop, so every racing or retried release is the same. */
export function stopReleaseRequestId(stopOperationId: string): string {
  return `stop:${stopOperationId}`;
}

export class AdjudicationWorker {
  readonly #store: AdjudicationWorkStore;
  readonly #leaseMs: number;
  readonly #sliceBudget: number;
  readonly #pollMs: number;
  readonly #pageSize: number;
  readonly #maxBackoffMs: number;
  readonly #concurrency: number;
  readonly #maxHeldProofs: number;
  readonly #newIntent: () => ClaimIntent;
  readonly #now: () => number;
  #stopped = true;
  /** Set by stop(): a proof in progress returns at its next slice. */
  #halting = false;
  #stoppingPromise: Promise<void> | undefined;
  #restartPending = false;
  #passTail: Promise<void> = Promise.resolve();
  #runningPass: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #renewalTimer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | undefined;
  readonly #activeRenewals = new Set<Promise<unknown>>();
  readonly #activePublishControllers = new Set<AbortController>();
  readonly #pendingLoads = new Set<Promise<unknown>>();
  readonly #detachedLoads = new Set<PendingJobLoad>();
  #consecutiveErrors = 0;
  readonly #releaseGraceMs: number;
  readonly #publishWaitMs: number;
  readonly #proofSliceMs: number;
  readonly #monotonic: () => number;
  /** Operations this worker holds a claim on whose proof needs more time, in claim order. */
  readonly #inFlight = new Map<string, InFlightJob>();
  /** Publications that failed, by game; retried with backoff in strict FIFO order on later passes. */
  readonly #unpublished = new Map<string, GameNoticeQueue>();
  /** Releases whose outcome is unknown (possibly committed), by game and exact stop; survive stop/start. */
  readonly #pendingReleases = new Map<string, { gameId: string; stopOperationId: string; attempts: number; dueAtMono: number }>();
  /** Stops released right after their own settlement during the current pass. */
  #releasedNow = 0;

  // Clean-code-guard narrow intentional exception: Constructor contains 14 decisions (13 declarative ?? defaults
  // plus baseline configuration assignment without behavioral branching). Preserves standard configuration pattern.
  // Revisit trigger: extract an options-resolution record if options exceed 15 or behavioral branching is introduced.
  constructor(private readonly options: AdjudicationWorkerOptions) {
    this.#store = options.store;
    this.#leaseMs = positiveMin(options.leaseMs ?? 30_000, 'leaseMs', 2);
    this.#sliceBudget = positive(options.sliceBudget ?? 2_000, 'sliceBudget');
    this.#pollMs = positive(options.pollMs ?? 250, 'pollMs');
    this.#pageSize = positive(options.pageSize ?? 20, 'pageSize');
    this.#maxBackoffMs = positive(options.maxBackoffMs ?? 30_000, 'maxBackoffMs');
    this.#concurrency = positiveBounded(options.concurrency ?? DEFAULT_CONCURRENCY, 'concurrency', MAX_CONTROLLER_CAPACITY);
    this.#maxHeldProofs = positiveBounded(
      options.maxHeldProofs ?? DEFAULT_MAX_HELD_PROOFS,
      'maxHeldProofs',
      MAX_CONTROLLER_CAPACITY,
    );
    this.#newIntent = options.newIntent ?? (() => PgAdjudicationStore.newClaimIntent());
    this.#now = options.now ?? (() => Date.now());
    this.#releaseGraceMs = nonnegative(options.releaseGraceMs ?? 1_000, 'releaseGraceMs');
    this.#publishWaitMs = positive(options.publishWaitMs ?? 1_000, 'publishWaitMs');
    this.#proofSliceMs = positive(options.proofSliceMs ?? 200, 'proofSliceMs');
    this.#monotonic = options.monotonic ?? (() => performance.now());
  }

  /** Total publications still outstanding across all games (for observability and tests). */
  get unpublishedCount(): number {
    let total = 0;
    for (const queue of this.#unpublished.values()) {
      total += queue.items.length;
    }
    return total;
  }

  /** Start passing at once, so work left by a process that stopped resumes immediately. */
  start(): void {
    if (this.#stoppingPromise) {
      this.#restartPending = true;
      return;
    }
    if (!this.#stopped && !this.#halting) return;
    this.#stopped = false;
    this.#halting = false;
    this.#restartPending = false;
    this.#schedule(0);
    this.#scheduleRenewal();
  }

  /** Stop scheduling and wait for an in-flight pass. A proof in progress stops at its next slice. */
  async stop(): Promise<void> {
    if (this.#stoppingPromise) {
      this.#restartPending = false;
      return this.#stoppingPromise;
    }
    if (this.#isCompletedStopped()) {
      this.#restartPending = false;
      return;
    }
    this.#stopped = true;
    this.#halting = true;
    this.#restartPending = false;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#renewalTimer) {
      clearTimeout(this.#renewalTimer);
      this.#renewalTimer = undefined;
    }
    for (const controller of this.#activePublishControllers) {
      controller.abort();
    }
    const stopping = this.#executeShutdown();
    this.#stoppingPromise = stopping;
    return stopping;
  }

  #isCompletedStopped(): boolean {
    return this.#halting && this.#stopped && this.#inFlight.size === 0 &&
      !this.#running && !this.#runningPass && this.#activeRenewals.size === 0 &&
      this.#activePublishControllers.size === 0 && this.#pendingLoads.size === 0;
  }

  async #executeShutdown(): Promise<void> {
    try {
      for (const held of this.#inFlight.values()) {
        held.load?.controller.abort();
      }
      await Promise.allSettled([this.#running, this.#runningPass, ...this.#activeRenewals, ...this.#pendingLoads]);
      for (const operationId of this.#inFlight.keys()) {
        this.#dropJob(operationId);
      }
      this.#inFlight.clear();
    } finally {
      this.#stoppingPromise = undefined;
      this.#finishShutdown();
    }
  }

  #finishShutdown(): void {
    if (!this.#restartPending) return;
    this.#restartPending = false;
    this.#stopped = false;
    this.#halting = false;
    this.#schedule(0);
    this.#scheduleRenewal();
  }

  /** One bounded pass: settle what is claimable, then release what is published and stopped. */
  async runPass(): Promise<AdjudicationPass> {
    if (this.#halting) {
      return this.#haltedPass();
    }
    const prior = this.#passTail;
    let release!: () => void;
    const currentPass = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#passTail = currentPass;
    this.#runningPass = currentPass;

    await prior;
    try {
      if (this.#halting) {
        return this.#haltedPass();
      }
      return await this.#executePass();
    } finally {
      if (this.#runningPass === currentPass) {
        this.#runningPass = undefined;
      }
      release();
    }
  }

  #haltedPass(): AdjudicationPass {
    return { settled: 0, released: 0, skipped: 0, failed: 0, pending: this.#inFlight.size, more: false };
  }

  async #executePass(): Promise<AdjudicationPass> {
    let settled = 0;
    let skipped = 0;
    let failed = 0;
    this.#releasedNow = 0;

    this.#scheduleRenewal();
    failed += await this.#flushPublications();
    failed += await this.#retryPendingReleases();
    const tally = (outcome: 'settled' | 'skipped' | 'pending'): void => {
      if (outcome === 'settled') settled += 1;
      else if (outcome === 'skipped') skipped += 1;
    };

    failed += await this.#sweepHeld(tally);
    const capacityBound = Math.min(this.#maxHeldProofs, MAX_CONTROLLER_CAPACITY);
    const freeCapacity = Math.max(0, capacityBound - this.#occupiedCapacity());
    const freshResult = await this.#admitFresh(freeCapacity, capacityBound, tally);
    failed += freshResult.failed;

    const stopsResult = await this.#sweepStops();
    failed += stopsResult.failed;
    const released = stopsResult.released + this.#releasedNow;

    const pending = this.#inFlight.size;
    const more =
      (freshResult.claimLimit > 0 && freshResult.claimableCount === freshResult.claimLimit) ||
      stopsResult.stopsCount === this.#pageSize ||
      pending > 0;
    return { settled, released, skipped, failed, pending, more };
  }

  async #sweepHeld(onOutcome: (outcome: 'settled' | 'skipped' | 'pending') => void): Promise<number> {
    let failed = 0;
    const held = [...this.#inFlight.values()];
    await this.#eachBounded(held, async (item) => {
      if (this.#inFlight.get(item.operationId) !== item) {
        onOutcome('skipped');
        return;
      }
      try {
        onOutcome(await this.#continue(item));
      } catch (error) {
        failed += 1;
        this.#fail('Adjudication failed for an operation; it is retried once its lease lapses', error, {
          gameId: item.gameId,
          operationId: item.operationId,
        });
      }
    });
    return failed;
  }

  async #admitFresh(
    freeCapacity: number,
    capacityBound: number,
    onOutcome: (outcome: 'settled' | 'skipped' | 'pending') => void,
  ): Promise<{ failed: number; claimLimit: number; claimableCount: number }> {
    const claimLimit = Math.min(this.#pageSize, freeCapacity);
    if (claimLimit <= 0 || this.#halting) {
      return { failed: 0, claimLimit, claimableCount: 0 };
    }
    const claimable = await this.#store.listClaimableAdjudications(claimLimit);
    const fresh = this.#filterFresh(claimable);
    let failed = 0;
    let reservedSlots = 0;
    await this.#eachBounded(fresh, async (op) => {
      if (this.#occupiedCapacity() + reservedSlots >= capacityBound) {
        onOutcome('skipped');
        return;
      }
      reservedSlots += 1;
      let slotTransferred = false;
      const onClaimed = (): void => {
        if (!slotTransferred) {
          slotTransferred = true;
          reservedSlots -= 1;
        }
      };
      try {
        onOutcome(await this.#adjudicate(op.gameId, op.operationId, op.generation, onClaimed));
      } catch (error) {
        failed += 1;
        this.#fail('Adjudication failed for an operation; it is retried once its lease lapses', error, op);
      } finally {
        if (!slotTransferred) {
          reservedSlots -= 1;
        }
      }
    });
    return { failed, claimLimit, claimableCount: claimable.length };
  }

  async #sweepStops(): Promise<{ released: number; failed: number; stopsCount: number }> {
    const excludedGameIds = [...new Set([...this.#unpublished.keys(), ...this.#pendingReleases.keys()])];
    const stops = await this.#store.listReleasableStops(this.#pageSize, this.#releaseGraceMs, excludedGameIds);
    let released = 0;
    let failed = 0;
    for (const stop of stops) {
      if (this.#halting) break;
      // An ambiguous attempt for this game is retried by the dedicated pending-release routine, not here.
      if (this.#pendingReleases.has(stop.gameId)) continue;
      try {
        await this.#release(stop.gameId, stop.stopOperationId);
        released += 1;
      } catch (error) {
        failed += 1;
        this.#fail('Clock release failed for a stop; it is retried on a later pass', error, stop);
      }
    }
    return { released, failed, stopsCount: stops.length };
  }

  #filterFresh(
    claimable: ReadonlyArray<{ gameId: string; operationId: string; generation: string }>,
  ): Array<{ gameId: string; operationId: string; generation: string }> {
    const fresh: Array<{ gameId: string; operationId: string; generation: string }> = [];
    const seen = new Set<string>();
    for (const op of claimable) {
      if (this.#inFlight.has(op.operationId) || seen.has(op.operationId)) continue;
      seen.add(op.operationId);
      fresh.push(op);
    }
    return fresh;
  }

  /** Run `fn` over `items` in order, at most `concurrency` at a time, until halted. */
  async #eachBounded<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
    if (items.length === 0) return;
    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < items.length && !this.#halting) {
        const item = items[next++]!;
        await fn(item);
      }
    };
    const count = Math.min(this.#concurrency, items.length);
    await Promise.all(Array.from({ length: count }, lane));
  }

  async #adjudicate(
    gameId: string,
    operationId: string,
    generation: string,
    onClaimed?: () => void,
  ): Promise<'settled' | 'skipped' | 'pending'> {
    const claimed = await this.#claim(gameId, operationId, generation);
    if (claimed === null) return 'skipped';
    const usable = await this.#ensureLiveClaimedGrant(claimed, gameId, operationId);
    if (usable === null) return 'skipped';
    const heldJob: InFlightJob = {
      gameId,
      operationId,
      grant: usable.grant,
      deadlineMono: usable.deadlineMono,
      jobInitialized: false,
    };
    this.#inFlight.set(operationId, heldJob);
    onClaimed?.();
    this.#scheduleRenewal();
    return this.#continue(heldJob);
  }

  #isClaimGrantUsable(grant: AdjudicationClaimGrant, gameId: string, operationId: string): boolean {
    if (grant.gameId !== gameId || grant.operationId !== operationId) return false;
    if (grant.executorId !== this.options.executorId) return false;
    return grant.leaseRemainingMs === undefined || grant.leaseRemainingMs > 0;
  }

  #isSameOperationGenerationGrant(
    initial: AdjudicationClaimGrant,
    updated: AdjudicationClaimGrant,
    gameId: string,
    operationId: string,
  ): boolean {
    return this.#isClaimGrantUsable(updated, gameId, operationId) &&
      updated.generation === initial.generation &&
      updated.claimId === initial.claimId;
  }

  /**
   * Perform at most one same-operation/generation fenced refresh when a newly granted DB claim
   * appears locally expired solely due to request-start projection across the DB fence.
   */
  async #ensureLiveClaimedGrant(
    claimed: { grant: AdjudicationClaimGrant; deadlineMono: number },
    gameId: string,
    operationId: string,
  ): Promise<{ grant: AdjudicationClaimGrant; deadlineMono: number } | null> {
    if (this.#halting || this.#inFlight.has(operationId)) return null;
    if (!this.#isClaimGrantUsable(claimed.grant, gameId, operationId)) return null;
    if (claimed.deadlineMono > this.#monotonic()) return claimed;

    const refreshStartMono = this.#monotonic();
    let updated: AdjudicationClaimGrant;
    try {
      updated = await this.#store.renewAdjudication({ grant: claimed.grant, extensionMs: this.#leaseMs });
    } catch (error) {
      if (error instanceof AdjudicationConflictError || error instanceof AdjudicationClaimExpiredError) {
        return null;
      }
      throw error;
    }
    if (this.#halting || this.#inFlight.has(operationId)) return null;
    if (!this.#isSameOperationGenerationGrant(claimed.grant, updated, gameId, operationId)) return null;

    const deadlineMono = this.#grantDeadlineMono(updated, refreshStartMono, refreshStartMono);
    if (deadlineMono <= this.#monotonic()) return null;
    return { grant: updated, deadlineMono };
  }

  #canReleaseImmediately(gameId: string, receipt: AdjudicationSettlementReceipt, published: boolean): boolean {
    if (this.#halting || !published) return false;
    if (this.#unpublished.has(gameId) || this.#pendingReleases.has(gameId)) return false;
    return receipt.resolvedEvent.clockCompletion?.kind === 'stopped';
  }

  async #settleAndRelease(
    gameId: string,
    operationId: string,
    grant: AdjudicationClaimGrant,
    retained?: number,
  ): Promise<void> {
    const resolutionAt = retained !== undefined ? retained : this.#now();
    const receipt = await this.#settle({ gameId, operationId, grant, resolutionAt });
    this.options.settledCounter?.inc();
    const published = await this.#publish({ kind: 'settled', gameId, receipt });
    if (this.#canReleaseImmediately(gameId, receipt, published)) {
      try {
        await this.#release(gameId, operationId);
        this.#releasedNow += 1;
      } catch (error) {
        this.#fail('Immediate clock release failed; the release sweep retries it', error, { gameId, operationId });
      }
    }
  }

  #occupiedCapacity(): number {
    return this.#inFlight.size + this.#detachedLoads.size;
  }

  #cleanupHeldJob(held: InFlightJob): void {
    if (this.#inFlight.get(held.operationId) === held) {
      this.#inFlight.delete(held.operationId);
      const pendingLoad = held.load;
      if (pendingLoad && !pendingLoad.settled) {
        this.#detachedLoads.add(pendingLoad);
        pendingLoad.cancelWait();
        pendingLoad.controller.abort();
        return;
      }
      this.#dropJob(held.operationId);
    }
  }

  #isHeldJobEligible(heldJob: InFlightJob): boolean {
    if (this.#halting) return false;
    return this.#inFlight.get(heldJob.operationId) === heldJob;
  }

  /**
   * Prove for one time slice and settle when ready. An unfinished proof keeps its claim and its local
   * job and is resumed next pass; any other outcome drops the local job.
   */
  async #continue(heldJob: InFlightJob): Promise<'settled' | 'skipped' | 'pending'> {
    if (!this.#isHeldJobEligible(heldJob)) return 'skipped';
    const { gameId, operationId } = heldJob;
    let keep = false;
    try {
      if (!heldJob.renewing && this.#isLeaseExpired(heldJob)) return 'skipped';
      heldJob.grant = await this.#renewHeldJob(heldJob);
      if (!this.#isHeldJobEligible(heldJob) || this.#isLeaseExpired(heldJob)) return 'skipped';
      const retained = this.#store.retainedResolutionAt(gameId, operationId);
      let grant = heldJob.grant;
      if (retained === undefined) {
        const proved = await this.#prove(gameId, operationId, heldJob);
        if (proved === null) return 'skipped';
        if (proved.status === 'pending') {
          heldJob.grant = proved.grant;
          keep = true;
          this.#scheduleRenewal();
          return 'pending';
        }
        grant = proved.grant;
      }
      if (!this.#isHeldJobEligible(heldJob) || this.#isLeaseExpired(heldJob)) {
        return 'skipped';
      }
      await this.#settleAndRelease(gameId, operationId, grant, retained);
      return 'settled';
    } catch (error) {
      if (error instanceof AdjudicationConflictError || error instanceof AdjudicationClaimExpiredError) {
        return 'skipped';
      }
      throw error;
    } finally {
      if (!keep) {
        this.#cleanupHeldJob(heldJob);
      }
    }
  }

  /**
   * Run the proof for at most one time slice, renewing the lease. An exhausted timeout question is
   * escalated while a tier remains; only then is a question concluded unresolved. Returns null when
   * halted, `pending` when the slice ran out, `ready` when the job can settle.
   */
  async #prove(
    gameId: string,
    operationId: string,
    heldJob: InFlightJob,
  ): Promise<{ status: 'ready' | 'pending'; grant: AdjudicationClaimGrant } | null> {
    let grant = heldJob.grant;
    const started = this.#monotonic();
    if (!heldJob.jobInitialized) {
      const loaded = await this.#loadProofJob(gameId, operationId, heldJob);
      if (!loaded) {
        return null;
      }
    }
    if (!this.#isHeldJobEligible(heldJob) || this.#isLeaseExpired(heldJob)) {
      return null;
    }
    let step = this.#store.stepProofJob(operationId, 0);
    while (step.status === 'active' || step.status === 'resource_limit') {
      if (this.#halting) return null;
      if (!heldJob.renewing && this.#isLeaseExpired(heldJob)) return null;
      grant = await this.#renewHeldJob(heldJob);
      if (!this.#isHeldJobEligible(heldJob) || this.#isLeaseExpired(heldJob)) {
        return null;
      }
      if (step.status === 'resource_limit') {
        step = this.#store.escalateProofJob(operationId)
          ? this.#store.stepProofJob(operationId, 0)
          : this.#store.concludeUnresolvedProofJob(operationId);
        continue;
      }
      if (this.#monotonic() - started >= this.#proofSliceMs) return { status: 'pending', grant };
      await yieldToLoop();
      const monoNow = this.#monotonic();
      if (!this.#isHeldJobEligible(heldJob) || this.#isLeaseExpired(heldJob, monoNow)) {
        return null;
      }
      const stopAt = Math.min(
        started + this.#proofSliceMs,
        monoNow + (heldJob.deadlineMono - monoNow) / 2,
      );
      step = this.#store.stepProofJob(
        operationId,
        this.#sliceBudget,
        () => {
          const checkMono = this.#monotonic();
          return checkMono >= stopAt || heldJob.deadlineMono <= checkMono;
        },
      );
      if (!this.#isHeldJobEligible(heldJob) || this.#isLeaseExpired(heldJob)) {
        return null;
      }
    }
    if (step.status !== 'ready') {
      throw new Error(`proof job ended ${step.status}, not ready`);
    }
    return { status: 'ready', grant };
  }

  async #loadProofJob(gameId: string, operationId: string, heldJob: InFlightJob): Promise<boolean> {
    const controller = new AbortController();
    let cancelWait!: () => void;
    const cancelledPromise = new Promise<'cancelled'>((resolve) => {
      cancelWait = () => resolve('cancelled');
    });
    const load: PendingJobLoad = {
      controller,
      cancelWait,
      settled: false,
    };
    heldJob.load = load;

    let rawPromise: Promise<string>;
    try {
      rawPromise = Promise.resolve(this.#store.createProofJob(gameId, operationId, controller.signal));
    } catch (error) {
      rawPromise = Promise.reject(error);
    }

    const trackedLoad = rawPromise.then<LoadOutcome, LoadOutcome>(
      (createdId) => ({ ok: true, createdId }),
      (error: unknown) => ({ ok: false, error }),
    ).then((outcome) => {
      load.settled = true;
      if (heldJob.load === load) {
        heldJob.load = undefined;
      }
      // If ownership was lost before the load settled, drop any late-installed
      // job only when no newer InFlightJob owns this operationId.
      if (this.#inFlight.get(operationId) !== heldJob && !this.#inFlight.has(operationId)) {
        this.#dropJob(operationId);
        if (
          outcome.ok &&
          typeof outcome.createdId === 'string' &&
          outcome.createdId.length > 0 &&
          outcome.createdId !== operationId &&
          !this.#inFlight.has(outcome.createdId)
        ) {
          this.#dropJob(outcome.createdId);
        }
      }
      return outcome;
    }).finally(() => {
      this.#pendingLoads.delete(trackedLoad);
      this.#detachedLoads.delete(load);
    });
    this.#pendingLoads.add(trackedLoad);

    const result = await Promise.race([trackedLoad, cancelledPromise]);
    if (result === 'cancelled') {
      return false;
    }
    if (!result.ok) {
      if (controller.signal.aborted || !this.#isHeldJobEligible(heldJob)) {
        return false;
      }
      throw result.error;
    }
    if (!this.#isHeldJobEligible(heldJob) || this.#isLeaseExpired(heldJob)) {
      return false;
    }
    heldJob.jobInitialized = true;
    return true;
  }

  #dropJob(operationId: string): void {
    try {
      this.#store.cancelProofJob(operationId);
    } catch {
      /* not active, or already gone */
    }
    try {
      this.#store.evictProofJob(operationId);
    } catch {
      /* already gone */
    }
  }

  /** Publish once; a failure is queued and retried with backoff on later passes until it succeeds in strict FIFO order. */
  async #publish(change: AdjudicationChange): Promise<boolean> {
    let queue = this.#unpublished.get(change.gameId);
    if (!queue) {
      queue = { items: [] };
      this.#unpublished.set(change.gameId, queue);
    }
    queue.items.push(change);
    if (this.#pendingReleases.has(change.gameId)) return false;
    return this.#drainGame(change.gameId, queue);
  }

  /** Drain a single game's FIFO queue of unpublished changes; returns true if the queue is now empty. */
  async #drainGame(gameId: string, queue: GameNoticeQueue): Promise<boolean> {
    if (this.#halting || queue.drainer || (queue.retryAtMono !== undefined && this.#monotonic() < queue.retryAtMono)) {
      return false;
    }
    let task!: Promise<boolean>;
    queue.drainer = task = Promise.resolve().then(async () => {
      try {
        while (queue.items.length > 0) {
          if (this.#halting || this.#pendingReleases.has(gameId)) return false;
          const next = queue.items[0]!;
          const controller = new AbortController();
          this.#activePublishControllers.add(controller);
          let published = false;
          let publishError: unknown;
          let hasError = false;
          let timedOut = false;
          try {
            const publishTask = Promise.resolve(this.options.publish(next, controller.signal)).then(() => true);
            publishTask.catch((error) => {
              if (!timedOut) return;
              if (isExpectedPublishCancellation(error, controller.signal)) return;
              try {
                this.#fail(
                  'Publication of an adjudication change failed after timeout; it is retried on a later pass',
                  error,
                  publishFailureContext(gameId, error),
                );
              } catch {
                // Detached post-timeout reporter failures must not surface as unhandled rejections.
              }
            });
            published = await this.#awaitDrain(gameId, publishTask, controller.signal, () => {
              timedOut = true;
              controller.abort();
            });
          } catch (error) {
            hasError = true;
            publishError = error;
          } finally {
            this.#activePublishControllers.delete(controller);
          }
          if (!published) {
            if (!this.#halting) {
              const retryCount = (queue.retryCount ?? 0) + 1;
              queue.retryCount = retryCount;
              const monoNow = this.#monotonic();
              queue.retryAtMono = monoNow + Math.min(this.#maxBackoffMs, this.#pollMs * 2 ** Math.min(retryCount, 20));
            }
            if (hasError && !isExpectedPublishCancellation(publishError, controller.signal)) {
              this.#fail(
                'Publication of an adjudication change failed; it is retried on a later pass',
                publishError,
                publishFailureContext(gameId, publishError),
              );
            }
            return false;
          }
          queue.retryCount = undefined;
          queue.retryAtMono = undefined;
          const index = queue.items.indexOf(next);
          if (index !== -1) {
            queue.items.splice(index, 1);
          }
        }
        if (queue.items.length === 0) {
          this.#unpublished.delete(gameId);
          return true;
        }
        return false;
      } finally {
        if (queue.drainer === task) {
          queue.drainer = undefined;
        }
      }
    });
    return task;
  }

  async #awaitDrain(
    gameId: string,
    task: Promise<boolean>,
    signal: AbortSignal,
    onExpire?: () => void,
  ): Promise<boolean> {
    let normalTimer: ReturnType<typeof setTimeout> | undefined;
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let timedOutReason: 'normal' | 'shutdown' | undefined;
    let resolveTimeout!: (value: boolean) => void;
    const timeout = new Promise<boolean>((resolve) => {
      resolveTimeout = resolve;
    });

    const detach = (reason: 'normal' | 'shutdown'): void => {
      if (settled) return;
      settled = true;
      timedOutReason = reason;
      resolveTimeout(false);
      onExpire?.();
    };

    const shutdownGraceMs = Math.min(this.#publishWaitMs, PUBLISH_SHUTDOWN_GRACE_MS);
    const armShutdownGrace = (): void => {
      if (settled || shutdownTimer !== undefined) return;
      shutdownTimer = setTimeout(() => {
        shutdownTimer = undefined;
        detach('shutdown');
      }, shutdownGraceMs);
      shutdownTimer.unref?.();
    };

    normalTimer = setTimeout(() => {
      normalTimer = undefined;
      detach('normal');
    }, this.#publishWaitMs);
    normalTimer.unref?.();

    const onAbort = (): void => {
      armShutdownGrace();
    };
    if (signal.aborted || this.#halting) {
      armShutdownGrace();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Track task settlement before any later timer callback can detach during the same tick.
    void task.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    try {
      const result = await Promise.race([task, timeout]);
      if (timedOutReason === 'normal') {
        this.options.logger?.error(
          'Publication of an adjudication change timed out; it is retried on a later pass',
          { gameId, publishWaitMs: this.#publishWaitMs },
        );
      } else if (timedOutReason === 'shutdown') {
        this.options.logger?.error(
          'Publication of an adjudication change timed out during shutdown; it is retried on a later pass',
          { gameId, publishShutdownGraceMs: shutdownGraceMs },
        );
      }
      return result;
    } finally {
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (normalTimer !== undefined) {
        clearTimeout(normalTimer);
        normalTimer = undefined;
      }
      if (shutdownTimer !== undefined) {
        clearTimeout(shutdownTimer);
        shutdownTimer = undefined;
      }
    }
  }

  /** Retry due outstanding publications in per-game FIFO order; returns how many are still pending. */
  async #flushPublications(): Promise<number> {
    let failed = 0;
    const entries = [...this.#unpublished.entries()];
    await this.#eachBounded(entries, async ([gameId, queue]) => {
      if (this.#pendingReleases.has(gameId)) return;
      const ok = await this.#drainGame(gameId, queue);
      if (!ok) failed += 1;
    });
    return failed;
  }

  #grantDeadlineMono(grant: AdjudicationClaimGrant, requestStartMono: number, fallbackStartMono = requestStartMono): number {
    const remainingMs = grant.leaseRemainingMs;
    if (typeof remainingMs === 'number' && Number.isFinite(remainingMs)) {
      return requestStartMono + remainingMs;
    }
    return fallbackStartMono + this.#leaseMs;
  }

  #isLeaseExpired(held: InFlightJob, monoNow = this.#monotonic()): boolean {
    return held.deadlineMono <= monoNow;
  }

  /** Claim with one intent, reusing it once when the reply is uncertain. A conflict means skip. */
  async #claim(
    gameId: string,
    operationId: string,
    expectedGeneration: string,
  ): Promise<{ grant: AdjudicationClaimGrant; deadlineMono: number } | null> {
    const intent = this.#newIntent();
    const params: ClaimAdjudicationParams = {
      gameId, operationId, executorId: this.options.executorId, expectedGeneration, leaseMs: this.#leaseMs, intent,
    };
    const firstAttemptMono = this.#monotonic();
    try {
      const grant = await this.#store.claimAdjudication(params);
      return {
        grant,
        deadlineMono: this.#grantDeadlineMono(grant, firstAttemptMono, firstAttemptMono),
      };
    } catch (error) {
      if (error instanceof AdjudicationConflictError) return null;
      const retryAttemptMono = this.#monotonic();
      try {
        const grant = await this.#store.claimAdjudication(params);
        return {
          grant,
          deadlineMono: this.#grantDeadlineMono(grant, retryAttemptMono, firstAttemptMono),
        };
      } catch (retryError) {
        if (retryError instanceof AdjudicationConflictError) return null;
        throw retryError;
      }
    }
  }

  #renewHeldJob(held: InFlightJob): Promise<AdjudicationClaimGrant> {
    const monoNow = this.#monotonic();
    const remaining = held.deadlineMono - monoNow;
    if (remaining > this.#leaseMs / 2) {
      return Promise.resolve(held.grant);
    }
    if (held.renewing) {
      return held.renewing;
    }
    if (held.nextRenewalAtMono !== undefined && monoNow < held.nextRenewalAtMono && remaining > 0) {
      return Promise.resolve(held.grant);
    }
    const requestStartMono = monoNow;
    const renewal = (async () => {
      try {
        const updated = await this.#store.renewAdjudication({
          grant: held.grant,
          extensionMs: this.#leaseMs,
        });
        if (this.#inFlight.get(held.operationId) === held) {
          held.grant = updated;
          held.deadlineMono = this.#grantDeadlineMono(updated, requestStartMono);
          held.renewalAttempts = 0;
          held.nextRenewalAtMono = undefined;
        }
        return updated;
      } catch (error) {
        return this.#handleRenewalFailure(held, error);
      } finally {
        held.renewing = undefined;
        this.#scheduleRenewal();
      }
    })();
    this.#activeRenewals.add(renewal);
    renewal
      .catch(() => {})
      .finally(() => {
        this.#activeRenewals.delete(renewal);
      });
    held.renewing = renewal;
    return renewal;
  }

  #handleRenewalFailure(held: InFlightJob, error: unknown): AdjudicationClaimGrant {
    if (error instanceof AdjudicationConflictError || error instanceof AdjudicationClaimExpiredError) {
      this.#cleanupHeldJob(held);
      throw error;
    }
    this.#fail('Renewal of an adjudication lease failed', error, {
      gameId: held.gameId,
      operationId: held.operationId,
    });
    const monoNow = this.#monotonic();
    if (this.#isLeaseExpired(held, monoNow)) {
      this.#cleanupHeldJob(held);
      throw error;
    }
    if (this.#inFlight.get(held.operationId) === held) {
      this.#recordRenewalFailure(held, monoNow);
    }
    return held.grant;
  }

  #recordRenewalFailure(held: InFlightJob, monoNow: number): void {
    held.renewalAttempts = (held.renewalAttempts ?? 0) + 1;
    const baseDelay = Math.max(1, Math.floor(this.#leaseMs / 20));
    const maxDelay = Math.max(1, Math.floor(this.#leaseMs / 4));
    const factor = 2 ** Math.min(held.renewalAttempts - 1, 6);
    const retryDelay = Math.min(maxDelay, baseDelay * factor);
    held.nextRenewalAtMono = monoNow + retryDelay;
  }

  #renewAllDueHeldJobs(): void {
    if (this.#halting) return;
    const monoNow = this.#monotonic();
    for (const held of [...this.#inFlight.values()]) {
      if (held.renewing) continue;
      if (this.#isLeaseExpired(held, monoNow)) {
        this.#cleanupHeldJob(held);
        continue;
      }
      if (held.nextRenewalAtMono !== undefined && monoNow < held.nextRenewalAtMono) {
        continue;
      }
      const remaining = held.deadlineMono - monoNow;
      if (remaining <= this.#leaseMs / 2) {
        this.#renewHeldJob(held).catch(() => {});
      }
    }
  }

  #renewalWaitForHeld(held: InFlightJob, monoNow: number): number {
    const remaining = held.deadlineMono - monoNow;
    if (held.nextRenewalAtMono !== undefined && held.nextRenewalAtMono > monoNow && remaining > 0) {
      return Math.min(held.nextRenewalAtMono - monoNow, remaining);
    }
    return Math.floor(remaining - this.#leaseMs / 2);
  }

  #scheduleRenewal(): void {
    if (this.#renewalTimer) {
      clearTimeout(this.#renewalTimer);
      this.#renewalTimer = undefined;
    }
    if (this.#halting || this.#inFlight.size === 0) return;
    const monoNow = this.#monotonic();
    let earliestWait = Number.POSITIVE_INFINITY;
    for (const held of this.#inFlight.values()) {
      if (held.renewing) continue;
      const wait = this.#renewalWaitForHeld(held, monoNow);
      if (wait < earliestWait) earliestWait = wait;
    }
    if (!Number.isFinite(earliestWait)) {
      this.#renewalTimer = undefined;
      return;
    }
    const maxDelay = Math.max(1, Math.floor(this.#leaseMs / 4));
    const delay = Math.min(Math.max(1, earliestWait), maxDelay);
    this.#renewalTimer = setTimeout(() => {
      this.#renewalTimer = undefined;
      this.#renewAllDueHeldJobs();
      this.#scheduleRenewal();
    }, delay);
    this.#renewalTimer.unref?.();
  }

  #boundDelayForHeld(delayMs: number): number {
    if (this.#inFlight.size === 0) return delayMs;
    const monoNow = this.#monotonic();
    let earliestRemaining = Number.POSITIVE_INFINITY;
    for (const held of this.#inFlight.values()) {
      const remaining = held.deadlineMono - monoNow;
      if (remaining < earliestRemaining) earliestRemaining = remaining;
    }
    const safeDelay = Math.max(0, Math.floor(earliestRemaining - this.#leaseMs / 2));
    return Math.min(delayMs, safeDelay);
  }

  /** Settle, retrying once with the same grant: a lost COMMIT reply answers from the database. */
  async #settle(params: SettleAdjudicationParams): Promise<AdjudicationSettlementReceipt> {
    try {
      return await this.#store.settleAdjudication(params);
    } catch (error) {
      if (error instanceof AdjudicationConflictError) throw error;
      return this.#store.settleAdjudication(params);
    }
  }

  async #release(gameId: string, stopOperationId: string): Promise<void> {
    const entry = this.#pendingReleases.get(gameId) ?? { gameId, stopOperationId, attempts: 0, dueAtMono: 0 };
    this.#pendingReleases.set(gameId, entry);
    let receipt: AdjudicationReleaseReceipt;
    try {
      const releaseFn = this.#store.releaseClocksForWorker ?? this.#store.releaseClocks;
      receipt = await releaseFn.call(this.#store, {
        gameId, releaseRequestId: stopReleaseRequestId(stopOperationId), at: this.#now(), expectedStopOperationId: stopOperationId,
      });
    } catch (error) {
      if (error instanceof AdjudicationConflictError) {
        this.#pendingReleases.delete(gameId); // definitive: this attempt can never succeed
      } else {
        // Possibly committed with a lost reply: keep retrying this exact stop, even once it leaves discovery.
        entry.attempts += 1;
        entry.dueAtMono = this.#monotonic() + Math.min(this.#maxBackoffMs, this.#pollMs * 2 ** Math.min(entry.attempts, 20));
        this.#pendingReleases.delete(gameId);
        this.#pendingReleases.set(gameId, entry);
      }
      throw error;
    }
    this.options.releasedCounter?.inc();
    let queue = this.#unpublished.get(gameId);
    if (!queue) {
      queue = { items: [] };
      this.#unpublished.set(gameId, queue);
    }
    queue.items.unshift({ kind: 'released', gameId, receipt });
    this.#pendingReleases.delete(gameId);
    await this.#drainGame(gameId, queue);
  }

  /** Retry due ambiguous releases by exact stop, before any newer release or publication for the game. */
  async #retryPendingReleases(): Promise<number> {
    const monoNow = this.#monotonic();
    const due: Array<{ gameId: string; stopOperationId: string }> = [];
    for (const entry of this.#pendingReleases.values()) {
      if (due.length >= this.#pageSize) break;
      if (entry.dueAtMono > monoNow) continue;
      due.push(entry);
    }
    let failed = 0;
    await this.#eachBounded(due, async (entry) => {
      try {
        await this.#release(entry.gameId, entry.stopOperationId);
        this.#releasedNow += 1;
      } catch (error) {
        failed += 1;
        this.#fail('Retry of an ambiguous clock release failed', error, entry);
      }
    });
    return failed;
  }

  #fail(message: string, error: unknown, context: object): void {
    this.options.failuresCounter?.inc();
    this.options.logger?.error(message, { ...context, error: describe(error) });
  }

  #schedule(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#running = this.#tick().finally(() => {
        this.#running = undefined;
      });
    }, delayMs);
  }

  async #tick(): Promise<void> {
    let pass: AdjudicationPass;
    try {
      pass = await this.runPass();
    } catch (error) {
      this.#consecutiveErrors += 1;
      this.#fail('Adjudication pass failed; retrying with backoff', error, {});
      this.#renewAllDueHeldJobs();
      const rawBackoff = Math.min(this.#maxBackoffMs, this.#pollMs * 2 ** this.#consecutiveErrors);
      this.#schedule(this.#boundDelayForHeld(rawBackoff));
      return;
    }
    this.#consecutiveErrors = 0;
    const progressed = pass.settled + pass.released > 0 || pass.pending > 0;
    const nextDelay = pass.more && progressed ? 0 : this.#pollMs;
    this.#schedule(this.#boundDelayForHeld(nextDelay));
  }
}

function nonnegative(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
  return value;
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

function positiveMin(value: number, name: string, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be a safe integer >= ${min}`);
  }
  return value;
}

function positiveBounded(value: number, name: string, max: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new RangeError(`${name} must be a positive safe integer <= ${max}`);
  }
  return value;
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function isExpectedPublishCancellation(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  if (error instanceof CommandOutcomeUnknownError) return false;
  if (error === signal.reason) return true;
  if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError') {
    return true;
  }
  return error instanceof AuthorityError && error.code === 'command_expired';
}

function publishFailureContext(
  gameId: string,
  error: unknown,
): { readonly gameId: string } | { readonly gameId: string; readonly requestId: string } {
  return error instanceof CommandOutcomeUnknownError
    ? { gameId, requestId: error.requestId }
    : { gameId };
}

/**
 * Publish a durable adjudication change through the game's owner, exactly like a server expiry
 * (ADR-0176): the owner folds the new durable suffix into its copy and broadcasts it to the room.
 */
export function routedAdjudicationChange(
  options: RoutedExpiryOptions,
): (change: AdjudicationChange, signal?: AbortSignal) => Promise<void> {
  const notify = routedExpiry(options, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' });
  return (change, signal) => notify(change.gameId, signal);
}
