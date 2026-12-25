import { ENDGAMES } from './endgame-catalog.js';

const KEY = 'morphy.endgames';
/** Solved with help or a move taken back, or without. */
export type Solved = 1 | 2;

/** What this browser remembers of the endgames solved in it. */
export function solvedEndgames(win: Window): ReadonlyMap<string, Solved> {
  try {
    const kept = JSON.parse(win.localStorage.getItem(KEY) ?? '{}') as Record<string, unknown> | null;
    return new Map(ENDGAMES.flatMap(({ id }) => {
      const how = kept?.[id];
      return how === 1 || how === 2 ? [[id, how] as const] : [];
    }));
  } catch {
    return new Map();
  }
}

export function rememberEndgame(win: Window, id: string, how: Solved): void {
  const solved = solvedEndgames(win);
  if ((solved.get(id) ?? 0) >= how) return;
  try { win.localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...solved, [id, how]]))); } catch { /* It counts for this visit only. */ }
}
