import { didExercise } from './training-day.js';

/** What is practised, and the name under which this browser keeps it. */
export type Practice = 'endgames' | 'openings';
/** Solved with help or a move taken back, or without. */
export type Solved = 1 | 2;

/** What this browser remembers of what was solved in it. */
export function solvedIn(win: Window, practice: Practice): ReadonlyMap<string, Solved> {
  try {
    const kept = JSON.parse(win.localStorage.getItem(`morphy.${practice}`) ?? '{}') as Record<string, unknown>;
    return new Map(Object.entries(kept).filter((entry): entry is [string, Solved] => entry[1] === 1 || entry[1] === 2));
  } catch {
    return new Map();
  }
}

export function rememberSolved(win: Window, practice: Practice, id: string, how: Solved): void {
  didExercise(win, practice, id);
  const solved = solvedIn(win, practice);
  if ((solved.get(id) ?? 0) >= how) return;
  try { win.localStorage.setItem(`morphy.${practice}`, JSON.stringify(Object.fromEntries([...solved, [id, how]]))); } catch { /* It counts for this visit only. */ }
}
