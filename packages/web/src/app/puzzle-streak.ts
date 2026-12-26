import { keepText, readKept } from './browser-store.js';
import type { Puzzle } from './puzzle-library.js';

/** A run of puzzles that get harder until the first miss (ADR-0197). The seed alone decides which ones, so a friend can be given the same run. */
export interface Run {
  readonly seed: string;
  readonly solved: number;
  /** How many were solved when one was skipped; a run allows one. */
  readonly skippedAt: number | null;
  /** What a friend reached on the same run. */
  readonly beat: number | null;
}
/** `before` is the best from before the open run. */
export interface Streaks { readonly best: number; readonly before: number; readonly run: Run | null }

const KEY = 'morphy.streak';
export const RUN_LENGTH = 120;
const EASIEST = 450, STEP = 35, HARDEST = 2850;
/** Among how many of the nearest puzzles one is drawn. */
const NEAREST = 60;
const isSeed = (text: string | null | undefined): text is string => /^[0-9a-z]{1,7}$/.test(text ?? '');
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= RUN_LENGTH;

export const newSeed = (random = Math.random): string => Math.floor(random() * 2 ** 32).toString(36);
export const levelOf = (place: number): number => Math.min(HARDEST, EASIEST + STEP * place);

/** Mulberry32: small, and the same on every device. The seed is a number written in base 36. */
export function numbers(seed: string): () => number {
  let state = Number.parseInt(seed, 36) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Every puzzle of a run, in order. Neighbouring levels reach into each other, so the drawn ones are put in order at the end. */
export function runOf(rows: readonly Puzzle[], seed: string): readonly Puzzle[] {
  const random = numbers(seed), used = new Set<string>();
  return Array.from({ length: RUN_LENGTH }, (_, place) => {
    const level = levelOf(place), off = ([, , , rating]: Puzzle): number => Math.abs(rating - level);
    let reach = 40, near: Puzzle[];
    do near = rows.filter((row) => off(row) <= reach && !used.has(row[0])); while (near.length < NEAREST && (reach *= 2) < HARDEST);
    const chosen = near[Math.floor(random() * near.length)]!;
    used.add(chosen[0]);
    return chosen;
  }).sort((a, b) => a[3] - b[3]);
}

export const placeOf = ({ solved, skippedAt }: Run): number => solved + (skippedAt === null ? 0 : 1);

export function readStreaks(win: Window): Streaks {
  try {
    const { best, before, run } = JSON.parse(readKept(win, KEY) ?? '{}') as { best?: unknown; before?: unknown; run?: Partial<Run> | null };
    const whole = run && isSeed(run.seed) && isCount(run.solved);
    return {
      best: isCount(best) ? best : 0, before: isCount(before) ? before : isCount(best) ? best : 0,
      run: whole ? { seed: run.seed!, solved: run.solved!, skippedAt: isCount(run.skippedAt) ? run.skippedAt : null, beat: isCount(run.beat) ? run.beat : null } : null,
    };
  } catch {
    return { best: 0, before: 0, run: null };
  }
}
export const saveStreaks = (win: Window, streaks: Streaks): void => keepText(win, KEY, JSON.stringify(streaks));

/** The run a friend sent, if the address holds one. */
export function sentRun(search: string): Run | null {
  const query = new URLSearchParams(search), seed = query.get('run'), beat = Number(query.get('beat') ?? NaN);
  return isSeed(seed) ? { seed, solved: 0, skippedAt: null, beat: isCount(beat) ? beat : null } : null;
}
export const runPath = (seed: string, solved: number): string => `/puzzles/streak?run=${seed}&beat=${solved}`;
