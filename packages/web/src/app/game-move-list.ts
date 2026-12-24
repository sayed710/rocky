/**
 * The game's moves in SAN, exactly as the server's ledger records them. Read-only while the game is
 * live. Once it is over and every position is known, the moves and the buttons under them step
 * through it.
 */
import type { MoveView } from '../net/ws-protocol.js';

export interface MountedGameMoveList {
  setMoves(moves: readonly MoveView[]): void;
  /** Whether each move's position is known, so picking one can show it. */
  setSteppable(steppable: boolean): void;
  /** Mark the position after `index` half-moves as the one on the board; 0 is the start. */
  select(index: number): void;
  dispose(): void;
}

const KEY_STEPS: Record<string, (at: number, last: number) => number> = {
  ArrowLeft: (at) => at - 1,
  ArrowRight: (at) => at + 1,
  Home: () => 0,
  End: (_at, last) => last,
};

export function mountGameMoveList(doc: Document, onStep: (index: number) => void = () => {}): MountedGameMoveList {
  const section = doc.getElementById('game-moves');
  const list = doc.getElementById('game-move-list');
  const nav = doc.getElementById('move-nav');
  const buttons = (['first', 'previous', 'next', 'last'] as const)
    .map((name) => doc.getElementById(`move-${name}`) as HTMLButtonElement | null);
  let cells: readonly HTMLElement[] = [];
  let count = 0;
  let current = 0;
  let steppable = false;

  const step = (index: number): void => {
    const target = Math.max(0, Math.min(count, index));
    if (steppable && target !== current) onStep(target);
  };
  const handlers = [() => step(0), () => step(current - 1), () => step(current + 1), () => step(count)];
  buttons.forEach((button, i) => button?.addEventListener('click', handlers[i]!));
  const onKey = (event: KeyboardEvent): void => {
    const next = KEY_STEPS[event.key];
    if (!steppable || !next || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    step(next(current, count));
  };
  section?.addEventListener('keydown', onKey);

  /** `aria-disabled`, not `disabled`: reaching either end must not drop the focus stepping relies on. */
  const renderNav = (): void => {
    if (nav) nav.hidden = !steppable;
    buttons.forEach((button, i) => button?.setAttribute('aria-disabled', String(i < 2 ? current === 0 : current === count)));
  };

  const cell = (text: string, className: string): HTMLElement => {
    const el = doc.createElement('span');
    el.className = className;
    el.textContent = text;
    return el;
  };
  const moveCell = (move: MoveView, index: number): HTMLElement => {
    if (!steppable) return cell(move.san, 'move-san');
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'move-san';
    button.textContent = move.san;
    // The list is one tab stop and the arrow keys move inside it.
    button.tabIndex = -1;
    button.addEventListener('click', () => step(index));
    return button;
  };

  const reveal = (): void => {
    if (!list) return;
    const active = cells[current - 1];
    if (current === count) list.scrollTop = list.scrollHeight;
    else if (!active) list.scrollTop = 0;
    // Only the list may scroll: `scrollIntoView` would also drag the page away from the board.
    // The list is positioned, so `offsetTop` is already measured from its own first row.
    else list.scrollTop = active.offsetTop - (list.clientHeight - active.offsetHeight) / 2;
  };
  // Results opening under the list take height from it, which would push the current move out.
  const resized = list && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reveal) : null;
  if (list) resized?.observe(list);

  const select = (index: number): void => {
    cells[current - 1]?.removeAttribute('aria-current');
    current = index;
    cells[index - 1]?.setAttribute('aria-current', 'true');
    renderNav();
    reveal();
  };

  let shown: readonly MoveView[] = [];
  const render = (index: number): void => {
    if (!section || !list) return;
    section.hidden = shown.length === 0;
    const rows = new Map<number, HTMLElement>();
    cells = shown.map((move, i) => {
      const number = Math.ceil(move.ply / 2);
      let row = rows.get(number);
      if (!row) {
        row = doc.createElement('li');
        row.append(cell(`${number}.`, 'move-number'));
        if (move.ply % 2 === 0) row.append(cell('…', 'move-san'));
        rows.set(number, row);
      }
      const san = moveCell(move, i + 1);
      row.append(san);
      return san;
    });
    list.replaceChildren(...rows.values());
    select(index);
  };
  render(0);

  return {
    setMoves(moves) {
      // The same moves again, after a reconnect, must not take the reader off the one they picked.
      const index = moves.length === count ? current : moves.length;
      shown = moves;
      count = moves.length;
      render(index);
    },
    setSteppable(next) {
      if (next === steppable) return;
      steppable = next;
      render(next ? current : count);
    },
    select,
    dispose() {
      resized?.disconnect();
      buttons.forEach((button, i) => button?.removeEventListener('click', handlers[i]!));
      section?.removeEventListener('keydown', onKey);
    },
  };
}
