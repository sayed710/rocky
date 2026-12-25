import { createHash } from 'node:crypto';
import { HttpError } from '../http/errors';
import type { Logger } from '../ports/logger';
import type { ArenaService } from './arena.service';
import { arenaFailureFields } from './arena-diagnostics';

const DAY_MS = 86_400_000;
const POLL_MS = 60_000;
/** One speed a day, in turn. */
const SPEEDS = [
  { kind: 'increment', initialMs: 180_000, incrementMs: 2_000, delayMs: 0 },
  { kind: 'increment', initialMs: 300_000, incrementMs: 3_000, delayMs: 0 },
  { kind: 'sudden_death', initialMs: 600_000, incrementMs: 0, delayMs: 0 },
] as const;

/** The same id in every process, so that replicas agree on the day's arena without a lock. */
export function dailyArenaId(day: string): string {
  const hex = createHash('sha256').update(`daily-arena:${day}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Names only the site itself gives. The page shows them as its own daily arena, so nobody else may take one. */
export const DAILY_ARENA_NAME = /^\s*daily\s+arena\s+\d{4}-\d\d-\d\d\s*$/i;

/** Keeps one arena open every day (UTC), so there is always a tournament to join. */
export class DailyArena {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private opened = '';

  constructor(private readonly arenas: ArenaService, private readonly logger?: Logger,
    private readonly now: () => number = Date.now) {}

  start(): void {
    this.timer ??= setInterval(() => this.tick(), POLL_MS);
    this.timer.unref?.();
    this.tick();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** Open today's arena unless it is open already. Safe to repeat and to race. */
  async ensure(): Promise<string> {
    const now = this.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const id = dailyArenaId(day);
    const midnight = now - now % DAY_MS + DAY_MS;
    if (this.opened === id) return id;
    try {
      await this.arenas.load(id);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      await this.arenas.create({
        id, name: `Daily Arena ${day}`, variant: 'standard',
        timeControl: SPEEDS[Math.floor(now / DAY_MS) % SPEEDS.length]!, durationMs: midnight - now,
      }).catch(async (failure: unknown) => {
        // Another replica may have opened it in the meantime. Then there is nothing wrong.
        await this.arenas.load(id).catch(() => { throw failure; });
      });
    }
    await this.arenas.startUntil(id, midnight);
    this.opened = id;
    return id;
  }

  private tick(): void {
    this.running ??= this.ensure().then(() => {}, (error: unknown) => {
      this.logger?.warn('The daily arena did not open; trying again', { operation: 'daily_arena', ...arenaFailureFields(error) });
    }).finally(() => { this.running = undefined; });
  }
}
