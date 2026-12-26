/** The games being played right now, on boards that move by themselves, and the latest finished ones (ADR-0187). */
import type { GambitClient } from '../api/client.js';
import { SPEEDS, type Speed, type WatchedGame } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { seatName } from './bot-levels.js';
import { el } from './dom.js';
import { miniBoard } from './mini-board.js';
import { formatClock } from './render-helpers.js';
import { getSpeedLabel, getVariantLabel } from './variant-labels.js';

const POLL_MS = 3_000;
const POLL_AFTER_FAILURE_MS = 10_000;
/** As many as the server shows at once: past that, a missing game may only have made room for a stronger one. */
const FULL = 24;
/** How long a finished game keeps its place before another one may take it. */
const FAREWELL_MS = 8_000;
const OFFERED: readonly Speed[] = SPEEDS.filter((speed) => speed !== 'ultrabullet');

interface Card { readonly item: HTMLElement; show(next: WatchedGame, over: boolean): void; tick(): void }
/** A place on the page. Games come and go, and the others stay where they are. */
interface Place { readonly id: string; readonly card: Card; shown: WatchedGame; overSince: number | null; missed: boolean }

export function speedFrom(search: string): Speed | null {
  const asked = new URLSearchParams(search).get('speed');
  return OFFERED.find((speed) => speed === asked) ?? null;
}

export function mountWatch({ doc, root, client, i18n }: { readonly doc: Document; readonly root: HTMLElement; readonly client: GambitClient; readonly i18n: I18nManager }) {
  const win = doc.defaultView!;
  const t = (en: string, arabic: string): string => (i18n.locale === 'ar' ? arabic : en);
  let speed = speedFrom(win.location.search);
  let places: Place[] = [];
  let finished: readonly { readonly id: string; readonly card: Card }[] = [];
  let state: 'loading' | 'ready' | 'failed' | 'late' = 'loading';
  let asked = 0;
  let timer: number | undefined;

  const tabs = el(doc, 'div', { class: 'watch-tabs', role: 'group' });
  const live = el(doc, 'ul', { class: 'watch-games' });
  const note = el(doc, 'div', { class: 'watch-note', role: 'status' });
  const past = el(doc, 'section', { class: 'watch-past', 'aria-labelledby': 'watch-past-title' });
  root.replaceChildren(tabs, note, live, past);

  function card(first: WatchedGame): Card {
    const { game } = first;
    const seat = (side: 'w' | 'b'): { row: HTMLElement; time: HTMLElement } => {
      const [name, rating] = side === 'w' ? [seatName(game, 'white', i18n), game.whiteRating] : [seatName(game, 'black', i18n), game.blackRating];
      const time = el(doc, 'span', { class: 'watch-clock', dir: 'ltr' });
      return { time, row: el(doc, 'span', { class: 'watch-seat' }, el(doc, 'i', { class: `watch-side is-${side}`, 'aria-hidden': 'true' }),
        el(doc, 'bdi', {}, name ?? t('Unknown player', 'لاعب غير معروف')), ...(rating == null ? [] : [el(doc, 'span', { class: 'watch-rating' }, String(Math.round(rating)))]), time) };
    };
    const black = seat('b'), white = seat('w');
    const about = el(doc, 'span', { class: 'watch-about' });
    let board = miniBoard(doc, first.fen, first);
    const link = el(doc, 'a', { class: 'watch-card', href: `/game/${game.id}`, 'data-route': 'game' }, black.row, board, white.row, about);
    let shown = first, since = win.performance.now();
    const tick = (): void => {
      const { clock, running } = shown;
      for (const [side, { time }] of [['w', white], ['b', black]] as const) {
        const left = clock ? clock[side] - (running === side ? win.performance.now() - since : 0) : null;
        const text = left === null ? '' : formatClock(left, game.speed === 'correspondence');
        if (time.textContent !== text) time.textContent = text;
      }
    };
    const show = (next: WatchedGame, over: boolean): void => {
      if (next.fen !== shown.fen || next.lastMove !== shown.lastMove) {
        const moved = miniBoard(doc, next.fen, next);
        board.replaceWith(moved);
        board = moved;
      }
      shown = over ? { ...next, running: null } : next;
      since = win.performance.now();
      const { result } = next.game;
      link.classList.toggle('is-over', over);
      for (const [side, { row, time }] of [['w', white], ['b', black]] as const) {
        time.classList.toggle('is-running', !over && next.running === side);
        row.classList.toggle('is-winner', over && result === (side === 'w' ? '1-0' : '0-1'));
      }
      const variant = game.variant === 'standard' ? [] : [getVariantLabel(game.variant, i18n)];
      about.replaceChildren(...(over ? [el(doc, 'strong', {}, result ? el(doc, 'bdi', { dir: 'ltr' }, result.replaceAll('1/2', '½')) : t('Game over', 'انتهت'))] : []),
        [getSpeedLabel(game.speed, i18n), ...variant, game.rated ? t('Rated', 'مصنّفة') : t('Casual', 'ودّية')].join(' · '));
      tick();
    };
    show(first, first.game.result !== null);
    return { item: el(doc, 'li', {}, link), show, tick };
  }

  /** Nothing may move under a pointer, or away from the keyboard. */
  const held = (list: Element): boolean => list.matches(':hover, :focus-within');

  /** Keep every game in its place. A new one waits for a finished one to say goodbye, or else goes to the end. */
  function settle(next: readonly WatchedGame[], ended: readonly WatchedGame[]): void {
    const now = win.performance.now(), waiting = next.filter(({ game }) => !places.some(({ id }) => id === game.id));
    places = places.flatMap((place) => {
      const news = next.find(({ game }) => game.id === place.id);
      if (news) return Object.assign(place, { shown: news, overSince: null, missed: false }, void place.card.show(news, false));
      const last = ended.find(({ game }) => game.id === place.id);
      const madeRoom = !last && place.overSince === null && next.length >= FULL;
      // Its end may be known only a moment after it left the list.
      if (madeRoom && !place.missed) return Object.assign(place, { missed: true });
      if (!madeRoom && (place.overSince === null || last)) {
        place.overSince ??= now;
        place.shown = last ?? place.shown;
        place.card.show(place.shown, true);
      }
      if (!madeRoom && now - place.overSince! < FAREWELL_MS) return place;
      const replacement = waiting.shift();
      if (!replacement) {
        if (held(live)) return place;
        place.card.item.remove();
        return [];
      }
      const taken = open(replacement);
      place.card.item.replaceWith(taken.card.item);
      return taken;
    });
    const leaving = places.filter(({ overSince, missed }) => missed || overSince !== null).length;
    for (const shown of waiting.slice(leaving)) {
      const place = open(shown);
      places.push(place);
      live.append(place.card.item);
    }
  }
  const open = (shown: WatchedGame): Place => ({ id: shown.game.id, card: card(shown), shown, overSince: null, missed: false });

  /** Newest first, unless somebody is on the list. */
  function settleFinished(next: readonly WatchedGame[]): void {
    if (past.querySelector('ul') && held(past)) return;
    finished = next.map((shown) => finished.find(({ id }) => id === shown.game.id) ?? { id: shown.game.id, card: card(shown) });
  }

  async function refresh(): Promise<void> {
    win.clearTimeout(timer);
    const mine = ++asked;
    if (doc.visibilityState === 'hidden') return;
    try {
      const answer = await client.games.live(speed ? { speed } : {});
      if (mine !== asked) return;
      state = 'ready';
      settle(answer.live, answer.finished);
      settleFinished(answer.finished);
    } catch {
      if (mine !== asked) return;
      state = state === 'ready' || state === 'late' ? 'late' : 'failed';
      timer = win.setTimeout(() => void refresh(), POLL_AFTER_FAILURE_MS);
      return draw();
    }
    timer = win.setTimeout(() => void refresh(), POLL_MS);
    draw();
  }

  function draw(): void {
    const names: readonly (readonly [Speed | null, string])[] = [[null, t('All live', 'كل المباشر')], ...OFFERED.map((each) => [each, getSpeedLabel(each, i18n)] as const)];
    tabs.setAttribute('aria-label', t('Speed', 'السرعة'));
    if (tabs.childElementCount === 0) {
      tabs.append(...names.map(([each]) => {
        const button = el(doc, 'button', { type: 'button' });
        button.addEventListener('click', () => choose(each));
        return button;
      }));
    }
    names.forEach(([each, name], i) => {
      tabs.children[i]!.textContent = name;
      tabs.children[i]!.setAttribute('aria-pressed', String(each === speed));
    });

    const said = state === 'loading' ? t('Loading…', 'جارٍ التحميل…') : state === 'failed' ? t('The games could not be loaded. Trying again…', 'تعذّر تحميل المباريات. نحاول مجددًا…')
      : state === 'late' ? t('The games have stopped updating. Trying again…', 'توقّف تحديث المباريات. نحاول مجددًا…')
      : places.length === 0 ? t('Nobody is playing here right now.', 'لا أحد يلعب هنا الآن.') : '';
    note.classList.toggle('is-late', state === 'late');
    if (note.dataset['said'] !== said) {
      note.dataset['said'] = said;
      note.replaceChildren(...(said ? [el(doc, 'p', {}, said)] : []),
        ...(state === 'ready' && said ? [el(doc, 'a', { class: 'button primary', href: '/', 'data-route': 'lobby' }, t('Play a game', 'العب مباراة'))] : []));
    }
    past.hidden = finished.length === 0;
    const listed = [i18n.locale, ...finished.map(({ id }) => id)].join(' ');
    if (past.dataset['for'] !== listed) {
      past.dataset['for'] = listed;
      past.replaceChildren(el(doc, 'h3', { id: 'watch-past-title' }, t('Just finished', 'انتهت للتو')), el(doc, 'ul', { class: 'watch-games is-past' }, ...finished.map((each) => each.card.item)));
    }
  }

  function restart(): void {
    places = [];
    finished = [];
    live.replaceChildren();
    state = 'loading';
    draw();
    void refresh();
  }
  function choose(next: Speed | null): void {
    if (next === speed) return;
    speed = next;
    win.history.replaceState(win.history.state, '', next ? `/watch?speed=${next}` : '/watch');
    restart();
  }

  const back = (): void => { if (doc.visibilityState === 'visible') void refresh(); };
  doc.addEventListener('visibilitychange', back);
  const clocks = win.setInterval(() => { for (const { card: each } of places) each.tick(); }, 250);
  const off = i18n.onLocaleChange(restart);
  restart();
  return {
    dispose(): void {
      asked++;
      win.clearTimeout(timer);
      win.clearInterval(clocks);
      doc.removeEventListener('visibilitychange', back);
      off();
      root.replaceChildren();
    },
  };
}
