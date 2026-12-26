import type { BroadcastGame, BroadcastRoundPage } from '../api/models.js';
import { broadcastPath } from './broadcast-api.js';
import type { BroadcastWords } from './broadcast-words.js';
import { el } from './dom.js';
import { miniBoard } from './mini-board.js';
import { formatClock } from './render-helpers.js';

const HOUR_MS = 3_600_000;
export const castClock = (ms: number): string => formatClock(ms, ms >= HOUR_MS);

/** What a player has left now: the clock runs for the side to move of a game still played. */
export function clockNow({ white, black, fen, lastMove, over, thinkingMs }: BroadcastGame, side: 'w' | 'b', sinceMs: number): number | null {
  const clock = (side === 'w' ? white : black).clockMs;
  const running = !over && lastMove !== null && fen.split(' ')[1] === side;
  return clock === null ? null : Math.max(0, clock - (running ? thinkingMs + sinceMs : 0));
}

/** The boards of a round, each in its place. Only what changed is drawn again, so nothing moves under a pointer. */
export function broadcastBoards(doc: Document, words: BroadcastWords, most = Infinity) {
  const win = doc.defaultView!;
  const list = el(doc, 'ul', { class: 'watch-games is-past cast-boards' });
  /** Pairings may still change before a round begins, and what is written about a player is corrected later. */
  const keyOf = ({ id, white, black }: BroadcastGame): string => [id, ...[white, black].flatMap(({ name, title, country }) => [name, title, country])].join('|');
  const cards = new Map<string, { readonly item: HTMLElement; readonly names: string; show(game: BroadcastGame): void; tick(): void }>();

  function card(first: BroadcastGame, roundId: string) {
    let shown = first, heardAt = win.performance.now();
    let board = miniBoard(doc, first.fen, first);
    const seat = (side: 'w' | 'b') => {
      const time = el(doc, 'span', { class: 'watch-clock', dir: 'ltr' });
      return { time, row: el(doc, 'span', { class: 'watch-seat' }, el(doc, 'i', { class: `watch-side is-${side}`, 'aria-hidden': 'true' }), ...words.short(side === 'w' ? first.white : first.black), time) };
    };
    const white = seat('w'), black = seat('b');
    const link = el(doc, 'a', { class: 'watch-card', href: broadcastPath(roundId, first.id), 'data-route': 'broadcast-game' }, black.row, board, white.row);
    const tick = (): void => {
      for (const [side, { time }] of [['w', white], ['b', black]] as const) {
        const { result } = shown, left = clockNow(shown, side, win.performance.now() - heardAt);
        const say = result ? (result === '1/2-1/2' ? '½' : (result === '1-0') === (side === 'w') ? '1' : '0') : left === null ? '' : castClock(left);
        if (time.textContent !== say) time.textContent = say;
      }
    };
    const show = (game: BroadcastGame): void => {
      if (game.fen !== shown.fen || game.lastMove !== shown.lastMove) {
        const moved = miniBoard(doc, game.fen, game);
        board.replaceWith(moved);
        board = moved;
      }
      shown = game;
      heardAt = win.performance.now();
      link.classList.toggle('is-over', game.over);
      const turn = game.fen.split(' ')[1];
      for (const [side, { row, time }] of [['w', white], ['b', black]] as const) {
        time.classList.toggle('is-running', !game.over && game.lastMove !== null && turn === side);
        row.classList.toggle('is-winner', game.result === (side === 'w' ? '1-0' : '0-1'));
      }
      tick();
    };
    show(first);
    return { item: el(doc, 'li', {}, link), names: `${first.white.name} ${first.black.name}`.toLowerCase(), show, tick };
  }

  const timer = win.setInterval(() => { for (const one of cards.values()) one.tick(); }, 1000);
  return {
    list,
    show({ games, round }: BroadcastRoundPage): void {
      const wanted = games.slice(0, most);
      const keys = new Set(wanted.map(keyOf));
      for (const [key, { item }] of cards) if (!keys.has(key)) { item.remove(); cards.delete(key); }
      wanted.forEach((game, i) => {
        const known = cards.get(keyOf(game));
        if (known) known.show(game);
        else {
          const made = card(game, round.id);
          cards.set(keyOf(game), made);
          list.insertBefore(made.item, list.children[i] ?? null);
        }
      });
    },
    /** Only the boards of players whose name has these letters. Returns how many are left. */
    find(letters: string): number {
      const wanted = letters.trim().toLowerCase();
      let left = 0;
      for (const { item, names } of cards.values()) {
        item.hidden = !names.includes(wanted);
        if (!item.hidden) left++;
      }
      return left;
    },
    dispose(): void { win.clearInterval(timer); },
  };
}
