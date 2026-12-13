/**
 * @packageDocumentation
 * Owner-side delivery of adjudication changes (Issue #124, ADR-0176).
 *
 * The worker notifies a game's owner after it settles or releases, but a notice can be lost: the
 * worker's process can die between its commit and its notice, or the route can fail. Delivery must
 * not depend on it. Only a game that is proving or stopped can be changed by the worker, and each
 * replica knows exactly which of its resident games are in those states. Every pass routes
 * adjudicationChanged through the command router for each such game, which claims ownership or
 * forwards to the owner to fold the durable log and publish whatever the worker committed.
 *
 * In addition, each replica periodically inspects a bounded fair batch of locally watched rooms
 * (`localGameIds()`, covering rooms and active join buffers) to recover silently admitted games
 * where proving state publication was lost before owner death (Qodo 1857452 finding 3f11e6cf).
 * A game with nothing new costs one read; a notice that did arrive makes the pass a no-op.
 *
 * Rotation & fairness: Locally watched room IDs are maintained in an in-memory rotation queue
 * bounded strictly by the current set of watched rooms. Surviving rooms retain their relative
 * FIFO order across passes, departed rooms are pruned, new arrivals are appended behind waiting
 * survivors, and chosen/inspected rooms rotate to the back. This guarantees liveness and fair
 * coverage for retained rooms even under dynamic room churn, and clears cleanly when all rooms close.
 *
 * Lifecycle & shutdown: `start()` and `stop()` share a lifecycle gate (`#stoppingPromise` /
 * `#restartPending`): repeated `stop()` calls coalesce onto the active drain, `start()` during an
 * unresolved `stop()` queues a single restart behind it without reopening routing or manual passes,
 * and a newer `stop()` cancels any queued restart. `stop()` drains already-dispatched work up to
 * `stopWaitMs`; because `CommandRouter.route()` takes no `AbortSignal`, `stopWaitMs` expiration only
 * fences supplemental local room updates (`sendStateToRoom`) and failure accounting—it does not
 * cancel already-dispatched authority publication.
 */

import { ADJUDICATION_ACTOR, type CommandRouter, type GameAuthority, type StateView } from '@chess-platform/realtime-gateway';
import type { Counter, Logger } from '@chess-platform/api';

export interface ResyncOwnership {
  holdsValidLease(gameId: string): boolean;
}

export interface AdjudicationResyncOptions {
  readonly authority: Pick<GameAuthority, 'adjudicatingGames' | 'needsAdjudicationResync'> &
    Partial<
      Pick<
        GameAuthority,
        'inspectWatchedResync' | 'captureResidentAdjudication' | 'clearStaleAdjudicatingResident'
      >
    >;
  readonly router: CommandRouter;
  /** Optional multi-node lease check so stale non-owned proving copies are cleared safely. */
  readonly ownership?: ResyncOwnership;
  /** Bounded source of locally watched games (e.g. RealtimeGateway). */
  readonly watched?: {
    /** Required fallback source of locally watched rooms and join buffers. */
    localGameIds(): Iterable<string>;
    /** Highest stateRevision observed by the local room, or undefined while join snapshot is pending. */
    observedRevisionFor(gameId: string): number | undefined;
    /** Receiver of authoritative state recovered during resync passes. */
    sendStateToRoom(gameId: string, state: StateView): void;
    /** Optional fast hint of rooms observed in proving/stopped states. */
    watchedAdjudicatingGames?(): Iterable<string>;
  };
  /** Delay between passes (default 1 s). */
  readonly intervalMs?: number;
  /** Maximum number of fast adjudicating games to route per pass (default 8). */
  readonly fastBatchSize?: number;
  /** Maximum wait per pass for fast and fallback routes before detaching slow ones (default min(intervalMs, 1 s)). */
  readonly fastWaitMs?: number;
  /** Maximum number of fallback locally watched rooms to inspect per pass (default 8). */
  readonly fallbackBatchSize?: number;
  /**
   * Maximum time stop() waits for already dispatched routes to settle (default 5 s). CommandRouter has no
   * cancellation signal: once stopWaitMs expires, stop() returns and the epoch guard only fences
   * supplemental local room updates (`sendStateToRoom`) and failure accounting—it does not cancel
   * already-dispatched authority publication inside `router.route()`.
   */
  readonly stopWaitMs?: number;
  readonly logger?: Logger;
  readonly failuresCounter?: Counter;
}

export class AdjudicationResync {
  readonly #intervalMs: number;
  readonly #fastBatchSize: number;
  readonly #fastWaitMs: number;
  readonly #fallbackBatchSize: number;
  readonly #stopWaitMs: number;
  #fastQueue: string[] = [];
  #watchedQueue: string[] = [];
  readonly #inFlight = new Map<string, Promise<boolean>>();
  readonly #detachedOnStop = new WeakSet<Promise<unknown>>();
  readonly #fastActive = new Set<string>();
  readonly #fallbackActive = new Set<string>();
  readonly #activeWaits = new Set<() => void>();
  #epoch = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | undefined;
  /** Scheduler not running (initial state). */
  #stopped = true;
  /** stop() called and no active start() has resumed since: manual runPass() must not start work. */
  #closed = false;
  #stoppingPromise: Promise<void> | undefined;
  #restartPending = false;

  constructor(private readonly options: AdjudicationResyncOptions) {
    this.#intervalMs = positiveInt(options.intervalMs, 1_000, 'intervalMs');
    this.#fastBatchSize = positiveInt(options.fastBatchSize, 8, 'fastBatchSize');
    this.#fastWaitMs = positiveInt(options.fastWaitMs, Math.min(this.#intervalMs, 1_000), 'fastWaitMs');
    this.#fallbackBatchSize = positiveInt(options.fallbackBatchSize, 8, 'fallbackBatchSize');
    this.#stopWaitMs = positiveInt(options.stopWaitMs, 5_000, 'stopWaitMs');
  }

  /**
   * Starts periodic resync passes. If a `stop()` drain is still in flight, queues a single restart
   * behind that stop promise instead of reopening routing before preexisting work drains.
   */
  start(): void {
    if (this.#stoppingPromise) {
      this.#restartPending = true;
      return;
    }
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#closed = false;
    this.#epoch += 1;
    this.#schedule();
  }

  /**
   * Stops scheduling, closes manual passes, cancels any queued restart, wakes active pass waits, and
   * drains already-dispatched preflights/routes up to `stopWaitMs`. Repeated calls while draining
   * coalesce onto the same stop promise.
   */
  stop(): Promise<void> {
    if (this.#stoppingPromise) {
      this.#restartPending = false;
      return this.#stoppingPromise;
    }
    this.#stopped = true;
    this.#closed = true;
    this.#epoch += 1;
    this.#restartPending = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const wake of this.#activeWaits) {
      wake();
    }
    const stopping = this.#executeShutdown();
    this.#stoppingPromise = stopping;
    return stopping;
  }

  async #executeShutdown(): Promise<void> {
    try {
      await this.#drainInFlight();
    } finally {
      this.#stoppingPromise = undefined;
      this.#finishShutdown();
    }
  }

  #finishShutdown(): void {
    if (!this.#restartPending) return;
    this.#restartPending = false;
    this.#stopped = false;
    this.#closed = false;
    this.#epoch += 1;
    this.#schedule();
  }

  /**
   * Waits for every already-dispatched preflight/route (scheduler or manual) to settle, bounded by
   * stopWaitMs. New work is fenced by #closed and #epoch (start() during stop() queues behind
   * #stoppingPromise). Past stopWaitMs, remaining tasks are detached from stop(): expiration only
   * fences supplemental local room updates and failure accounting, and does not cancel
   * already-dispatched authority publication—in-flight route side effects remain bounded only by the
   * router's own transport/authority contract.
   */
  async #drainInFlight(): Promise<void> {
    const inFlightEntries = [...this.#inFlight.values()].filter((task) => !this.#detachedOnStop.has(task));
    const pending: Promise<unknown>[] = [...inFlightEntries];
    if (this.#running) pending.push(this.#running);
    if (pending.length === 0) return;
    const timerRef: { handle?: ReturnType<typeof setTimeout> } = {};
    const deadline = new Promise<'timeout'>((resolve) => {
      timerRef.handle = setTimeout(() => resolve('timeout'), this.#stopWaitMs);
      timerRef.handle.unref?.();
    });
    const outcome = await Promise.race([Promise.allSettled(pending).then(() => 'drained' as const), deadline]);
    if (timerRef.handle !== undefined) clearTimeout(timerRef.handle);
    if (outcome === 'timeout') {
      for (const task of inFlightEntries) {
        this.#detachedOnStop.add(task);
      }
      try {
        this.options.logger?.warn('Adjudication resync stop detached routes still in flight', {
          inFlight: inFlightEntries.length,
        });
      } catch {
        // Injected logger failure during timeout accounting must not abort stop().
      }
    }
  }

  /** Fold the log into a bounded fair batch of fast games, plus a reserved fair batch of local rooms. */
  async runPass(): Promise<number> {
    if (this.#closed) return 0;
    const passEpoch = this.#epoch;
    const fast = this.#fastCandidates();
    if (this.#closed || passEpoch !== this.#epoch) return 0;
    const fastCapacity = Math.max(0, this.#fastBatchSize - this.#fastActive.size);
    const fallbackCapacity = Math.max(0, this.#fallbackBatchSize - this.#fallbackActive.size);
    const fastBatch = this.#selectFastCandidates(fast, fastCapacity);
    if (this.#closed || passEpoch !== this.#epoch) return 0;
    const fallbackBatch = this.#selectFallbackCandidates(fast, fallbackCapacity);
    if (this.#closed || passEpoch !== this.#epoch) return 0;

    // Launch fast candidates first to preserve priority ordering when ready, while running fallback
    // concurrently under independent reserved lane capacities and a single pass deadline.
    const fastTasks = fastBatch.map((gameId) => this.#startCandidate(gameId, 'fast', passEpoch));
    const fallbackTasks = fallbackBatch.map((gameId) => this.#startCandidate(gameId, 'fallback', passEpoch));

    const outcomes = await this.#awaitPassTasks([...fastTasks, ...fallbackTasks], passEpoch);

    let failed = 0;
    for (const ok of outcomes) {
      if (!ok) failed += 1;
    }
    return failed;
  }

  #fastCandidates(): Set<string> {
    const candidates = new Set<string>(this.options.authority.adjudicatingGames());
    if (this.options.watched?.watchedAdjudicatingGames) {
      for (const gameId of this.options.watched.watchedAdjudicatingGames()) {
        candidates.add(gameId);
      }
    }
    return candidates;
  }

  #selectFastCandidates(fast: ReadonlySet<string>, capacity: number): string[] {
    this.#fastQueue = syncQueue(this.#fastQueue, fast, false);
    const picked = selectFromQueue(this.#fastQueue, capacity, (gameId) => this.#inFlight.has(gameId));
    this.#fastQueue = picked.queue;
    return picked.selected;
  }

  #selectFallbackCandidates(fast: ReadonlySet<string>, capacity: number): string[] {
    const current = this.options.watched ? new Set(this.options.watched.localGameIds()) : new Set<string>();
    this.#watchedQueue = syncQueue(this.#watchedQueue, current, true);
    const picked = selectFromQueue(
      this.#watchedQueue,
      capacity,
      (gameId) => fast.has(gameId) || this.#inFlight.has(gameId),
    );
    this.#watchedQueue = picked.queue;
    return picked.selected;
  }

  #startCandidate(gameId: string, lane: 'fast' | 'fallback', passEpoch: number): Promise<boolean> {
    const existing = this.#inFlight.get(gameId);
    if (existing) return existing;
    if (this.#closed || passEpoch !== this.#epoch) return Promise.resolve(true);
    const laneSet = lane === 'fast' ? this.#fastActive : this.#fallbackActive;
    laneSet.add(gameId);
    let resolveTask!: (ok: boolean) => void;
    const task = new Promise<boolean>((resolve) => {
      resolveTask = resolve;
    });
    // Register ownership before synchronous collaborator dispatch so an in-call stop() snapshots and drains it.
    this.#inFlight.set(gameId, task);
    const settle = (ok: boolean): void => {
      if (this.#inFlight.get(gameId) === task) {
        this.#inFlight.delete(gameId);
      }
      laneSet.delete(gameId);
      resolveTask(ok);
    };
    void this.#routeCandidate(gameId, lane === 'fallback', passEpoch).then(settle, () => settle(false));
    return task;
  }

  async #awaitPassTasks(tasks: readonly Promise<boolean>[], passEpoch: number): Promise<boolean[]> {
    if (tasks.length === 0 || this.#closed || passEpoch !== this.#epoch) return [];
    const outcomes: Array<boolean | undefined> = tasks.map(() => undefined);
    let settledCount = 0;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wakeRef: (() => void) | undefined;

    await new Promise<void>((resolve) => {
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (wakeRef !== undefined) {
          this.#activeWaits.delete(wakeRef);
          wakeRef = undefined;
        }
        resolve();
      };

      if (this.#closed || passEpoch !== this.#epoch) {
        finish();
        return;
      }

      wakeRef = finish;
      this.#activeWaits.add(finish);

      timer = setTimeout(finish, this.#fastWaitMs);
      timer.unref?.();

      const recordOutcome = (index: number, ok: boolean): void => {
        outcomes[index] = ok;
        settledCount += 1;
        if (settledCount === tasks.length) {
          finish();
        }
      };

      for (let i = 0; i < tasks.length; i++) {
        const index = i;
        void tasks[index]!.then(
          (ok) => recordOutcome(index, ok),
          () => recordOutcome(index, false),
        );
      }
    });

    return outcomes.filter((ok): ok is boolean => ok !== undefined);
  }

  async #routeCandidate(gameId: string, isFallback: boolean, passEpoch: number): Promise<boolean> {
    try {
      if (passEpoch !== this.#epoch) return true;
      if (isFallback) {
        const observedRevision = this.options.watched?.observedRevisionFor(gameId);
        if (this.options.authority.inspectWatchedResync) {
          const plan = await this.options.authority.inspectWatchedResync(gameId, observedRevision);
          if (passEpoch !== this.#epoch) return true;
          if (plan.kind === 'none') return true;
          if (plan.kind === 'deliverState') {
            this.options.watched?.sendStateToRoom(gameId, plan.state);
            return true;
          }
        } else if (!(await this.options.authority.needsAdjudicationResync(gameId, observedRevision))) {
          return true;
        }
        if (passEpoch !== this.#epoch) return true;
      }
      const residentSnapshot = this.options.authority.captureResidentAdjudication?.(gameId);
      const result = await this.options.router.route(gameId, ADJUDICATION_ACTOR, { kind: 'adjudicationChanged' });
      // Stop/restart epoch expiration only fences the supplemental local room update; it does not
      // cancel already-dispatched authority publication inside router.route().
      if (passEpoch === this.#epoch) {
        this.options.watched?.sendStateToRoom(gameId, result.state);
        if (residentSnapshot !== undefined) {
          const holdsLease = this.options.ownership?.holdsValidLease(gameId);
          this.options.authority.clearStaleAdjudicatingResident?.(
            gameId,
            residentSnapshot,
            result.state,
            holdsLease,
          );
        }
      }
      return true;
    } catch (error) {
      if (passEpoch === this.#epoch) {
        try {
          this.options.failuresCounter?.inc();
        } catch {
          // Injected counter failures must not escape as unhandled rejections.
        }
        try {
          this.options.logger?.warn('Adjudication resync failed for a game; it is retried next pass', {
            gameId,
            error: error instanceof Error ? error.message : String(error),
          });
        } catch {
          // Injected logger failures must not escape as unhandled rejections.
        }
      }
      return false;
    }
  }

  #schedule(): void {
    if (this.#stopped || this.#timer !== undefined) return;
    const scheduledEpoch = this.#epoch;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#stopped || scheduledEpoch !== this.#epoch) return;
      const run = this.runPass()
        .then(() => undefined, () => undefined)
        .finally(() => {
          if (this.#running === run) {
            this.#running = undefined;
          }
          if (!this.#stopped && scheduledEpoch === this.#epoch) {
            this.#schedule();
          }
        });
      this.#running = run;
    }, this.#intervalMs);
  }
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return resolved;
}

function syncQueue(queue: string[], current: ReadonlySet<string>, sortArrivals: boolean): string[] {
  if (current.size === 0) return [];
  const surviving = queue.filter((id) => current.has(id));
  const known = new Set(surviving);
  const newArrivals: string[] = [];
  for (const id of current) {
    if (!known.has(id)) {
      newArrivals.push(id);
    }
  }
  if (sortArrivals) newArrivals.sort();
  return [...surviving, ...newArrivals];
}

/**
 * Picks up to `budget` non-skipped ids scanning from the head, rotating every inspected id (skipped or
 * not) behind the untouched tail. One linear scan and one slice rotation; the input is not mutated.
 */
function selectFromQueue(
  queue: readonly string[],
  budget: number,
  skip: (gameId: string) => boolean,
): { selected: string[]; queue: string[] } {
  const selected: string[] = [];
  let inspected = 0;
  while (inspected < queue.length && selected.length < budget) {
    const gameId = queue[inspected]!;
    inspected += 1;
    if (!skip(gameId)) selected.push(gameId);
  }
  return { selected, queue: [...queue.slice(inspected), ...queue.slice(0, inspected)] };
}
