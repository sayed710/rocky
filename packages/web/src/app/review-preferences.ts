/** What the player chose for reviews. Kept on this device; the server never sees it. */
export interface ReviewPreferences {
  /** Read every explanation aloud. */
  readonly voice: boolean;
  readonly arrows: boolean;
  readonly marks: boolean;
  /** The kind of each move in a tournament game, on the piece that made it. */
  readonly kinds: boolean;
  readonly bar: boolean;
  readonly times: boolean;
  /** The analysis board's engine, and how many of its lines to show. */
  readonly engine: boolean;
  /** Ask Leela instead of Stockfish, where the server has it. */
  readonly leela: boolean;
  readonly lines: 1 | 2 | 3 | 4 | 5;
  /** Seconds between moves while a line or the game plays by itself. */
  readonly delay: 1 | 2 | 3;
}

const KEY = 'morphy.review';
const DEFAULTS: ReviewPreferences = { voice: false, arrows: true, marks: true, kinds: false, bar: true, times: true, engine: true, leela: false, lines: 3, delay: 1 };
const SWITCHES = ['voice', 'arrows', 'marks', 'kinds', 'bar', 'times', 'engine', 'leela'] as const;

interface Store { value: ReviewPreferences; readonly listeners: Set<() => void> }
const stores = new WeakMap<Document, Store>();

/** Accept only known values, so a damaged or older entry falls back field by field. */
function parse(text: string | null): ReviewPreferences {
  let saved: Partial<Record<keyof ReviewPreferences, unknown>> = {};
  try { saved = Object(JSON.parse(text ?? '{}')) as typeof saved; } catch { /* unreadable: defaults */ }
  const delay = ([1, 2, 3] as const).find((seconds) => seconds === saved.delay) ?? DEFAULTS.delay;
  const lines = ([1, 2, 3, 4, 5] as const).find((count) => count === saved.lines) ?? DEFAULTS.lines;
  const switches = Object.fromEntries(SWITCHES.map((name) =>
    [name, typeof saved[name] === 'boolean' ? saved[name] : DEFAULTS[name]])) as Pick<ReviewPreferences, typeof SWITCHES[number]>;
  return { ...switches, delay, lines };
}

function storeOf(doc: Document): Store {
  const known = stores.get(doc);
  if (known) return known;
  let text: string | null = null;
  try { text = doc.defaultView?.localStorage?.getItem(KEY) ?? null; } catch { /* storage refused */ }
  const store: Store = { value: parse(text), listeners: new Set() };
  stores.set(doc, store);
  return store;
}

export const reviewPreferences = (doc: Document): ReviewPreferences => storeOf(doc).value;

export function setReviewPreferences(doc: Document, change: Partial<ReviewPreferences>): void {
  const store = storeOf(doc);
  store.value = { ...store.value, ...change };
  try { doc.defaultView?.localStorage?.setItem(KEY, JSON.stringify(store.value)); } catch { /* lasts until the page closes */ }
  for (const listener of [...store.listeners]) listener();
}

/** Hear about every change; returns the way to stop. */
export function onReviewPreferences(doc: Document, listener: () => void): () => void {
  const { listeners } = storeOf(doc);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
