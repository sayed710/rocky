/** What was cleared in solo chess, kept in this browser (ADR-0198). */
import { streak } from './daily-calendar.js';
import { MOST_LEVELS } from './solo-chess.js';

export interface SoloProgress {
  /** Levels cleared, and those of them cleared without a hint. */
  readonly done: ReadonlySet<number>;
  readonly clean: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  /** Most boards in three minutes. */
  readonly rush: number;
}

const KEY = 'morphy.solo';
const KEPT_DAYS = 400;
const whole = (value: unknown, most: number): number[] => (Array.isArray(value) ? value.filter((one): one is number => Number.isInteger(one) && one >= 1 && one <= most) : []);

export function readSolo(win: Window): SoloProgress {
  try {
    const { done, clean, days, rush } = JSON.parse(win.localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    return { done: new Set(whole(done, MOST_LEVELS)), clean: new Set(whole(clean, MOST_LEVELS)), days: new Set(whole(days, 1e6)), rush: whole([rush], 1e4)[0] ?? 0 };
  } catch { return { done: new Set(), clean: new Set(), days: new Set(), rush: 0 }; }
}
function keep(win: Window, { done, clean, days, rush }: SoloProgress): void {
  try { win.localStorage.setItem(KEY, JSON.stringify({ done: [...done], clean: [...clean], days: [...days].slice(-KEPT_DAYS), rush })); } catch { /* It counts for this visit only. */ }
}
export function clearedLevel(win: Window, level: number, helped: boolean): void {
  const known = readSolo(win);
  keep(win, { ...known, done: new Set([...known.done, level]), clean: helped ? known.clean : new Set([...known.clean, level]) });
}
export function clearedDay(win: Window, day: number): void {
  const known = readSolo(win);
  keep(win, { ...known, days: new Set([...known.days, day]) });
}
export function rushed(win: Window, solved: number): void {
  const known = readSolo(win);
  if (solved > known.rush) keep(win, { ...known, rush: solved });
}

/** The first level not cleared yet. */
export function openLevel({ done }: SoloProgress): number {
  let level = 1;
  while (done.has(level) && level < MOST_LEVELS) level++;
  return level;
}
export const daysRunning = ({ days }: SoloProgress, today: number): number => streak(new Map([...days].map((day) => [day, true])), today);
