/** What a browser that refuses to store anything was asked to keep. It lasts as long as the visit. */
const unsaved = new WeakMap<Window, Map<string, string>>();

export function readKept(win: Window, key: string): string | null {
  const held = unsaved.get(win)?.get(key);
  if (held !== undefined) return held;
  try { return win.localStorage.getItem(key); } catch { return null; }
}

export function keepText(win: Window, key: string, text: string): void {
  const held = unsaved.get(win) ?? new Map<string, string>();
  try {
    win.localStorage.setItem(key, text);
    held.delete(key);
  } catch {
    unsaved.set(win, held.set(key, text));
  }
}
