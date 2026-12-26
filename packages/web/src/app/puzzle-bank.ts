/** What this browser remembers of puzzles solved without a rating, for each player who uses it. */
export interface Bank { readonly solved: ReadonlySet<string>; readonly missed: ReadonlySet<string>; readonly played: ReadonlySet<string> }

const ids = (text = ''): ReadonlySet<string> => new Set(text.split(',').filter(Boolean));
const keyOf = (userId: string | undefined, name: string): string => `morphy.practice.${userId ?? 'guest'}.${name}`;

/** The record is `solved|missed|played`. The oldest ones were kept under two names and did not say what was played. */
export function parseBank(record: string, solved = '', missed = ''): Bank {
  const [done = '', retry = '', played] = record ? record.split('|') : [solved, missed];
  return { solved: ids(done), missed: ids(retry), played: ids(played ?? done) };
}
export const bankRecord = ({ solved, missed, played }: Bank): string => [solved, missed, played].map((set) => [...set].join(',')).join('|');

export function readBank(win: Window, userId: string | undefined): Bank {
  try {
    const [record, solved, missed] = ['bankProgress', 'bankSolved', 'bankMissed'].map((name) => win.localStorage.getItem(keyOf(userId, name)) ?? '');
    return parseBank(record!, solved, missed);
  } catch {
    return parseBank('');
  }
}

/** The latest try counts: a puzzle missed once and then solved unaided is solved. */
export function rememberPuzzle(win: Window, userId: string | undefined, id: string, right: boolean): void {
  const { solved, missed, played } = readBank(win, userId);
  const without = (set: ReadonlySet<string>): Set<string> => new Set([...set].filter((one) => one !== id));
  const next = { solved: right ? without(solved).add(id) : without(solved), missed: right ? without(missed) : without(missed).add(id), played: without(played).add(id) };
  try { win.localStorage.setItem(keyOf(userId, 'bankProgress'), bankRecord(next)); } catch { /* It counts for this visit only. */ }
}
