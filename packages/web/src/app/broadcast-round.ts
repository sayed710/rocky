import type { BroadcastsApi } from '../api/broadcasts.js';
import type { BroadcastGame, BroadcastRoundPage } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { broadcastPath, followRound, standings } from './broadcast-api.js';
import { broadcastBoards } from './broadcast-boards.js';
import { broadcastWords } from './broadcast-words.js';
import { el } from './dom.js';
import { goTo } from './router.js';

/** With fewer boards there is nothing to look for. */
const SEARCHED = 8;

export interface BroadcastRoundOptions { readonly doc: Document; readonly root: HTMLElement; readonly api: BroadcastsApi; readonly i18n: I18nManager; readonly roundId: string }

/** One round of a tournament: all its boards as they are played, the other rounds, and the points so far. */
export function mountBroadcastRound({ doc, root, api, i18n, roundId }: BroadcastRoundOptions) {
  const win = doc.defaultView!;
  const words = broadcastWords(doc, i18n), { t } = words;
  let page: BroadcastRoundPage | null = null;
  let trouble: unknown = null;
  let view: 'boards' | 'table' = 'boards';
  /** The games of every round before this one, once somebody asked for the table. */
  let earlier: readonly BroadcastGame[] | 'loading' | 'failed' | null = null;
  let disposed = false;
  let draw = (): void => {};
  let tearDown = (): void => {};

  function build(): void {
    const boards = broadcastBoards(doc, words);
    const title = el(doc, 'h1', { id: 'broadcast-title' });
    const about = el(doc, 'p', { class: 'cast-about' });
    const rounds = el(doc, 'select', { 'aria-label': t('Round', 'الجولة'), dir: 'auto' });
    const letters = el(doc, 'input', { type: 'search', maxlength: '60', autocomplete: 'off', placeholder: t('Player name', 'اسم اللاعب'), 'aria-label': t('Find a player', 'ابحث عن لاعب') });
    const tab = (name: string, which: typeof view): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button' }, name);
      made.addEventListener('click', () => { view = which; if (which === 'table') void readTable(); draw(); });
      return made;
    };
    const boardsTab = tab(t('Boards', 'الرقع'), 'boards'), tableTab = tab(t('Standings', 'الترتيب'), 'table');
    const tools = el(doc, 'div', { class: 'cast-tools' }, el(doc, 'div', { class: 'watch-tabs', role: 'group' }, boardsTab, tableTab), rounds, letters);
    const note = el(doc, 'div', { class: 'watch-note', role: 'status' });
    const table = el(doc, 'div', { class: 'cast-table' });
    root.replaceChildren(el(doc, 'p', { class: 'endgame-place' }, el(doc, 'a', { href: '/broadcasts', 'data-route': 'broadcasts' }, t('All tournaments', 'كل البطولات'))),
      title, about, tools, note, boards.list, table);

    rounds.addEventListener('change', () => goTo(win, broadcastPath(rounds.value)));
    letters.addEventListener('input', () => draw());

    let filled = '';
    draw = () => {
      boardsTab.setAttribute('aria-pressed', String(view === 'boards'));
      tableTab.setAttribute('aria-pressed', String(view === 'table'));
      tools.hidden = !page;
      if (page) {
        const { event, round, games } = page;
        title.replaceChildren(el(doc, 'bdi', {}, event.name));
        about.replaceChildren(...(round.state === 'live' ? [el(doc, 'span', { class: 'cast-live' }, t('Live', 'مباشر'))] : []),
          ...(round.startsAt === null ? [] : [el(doc, 'time', { datetime: new Date(round.startsAt).toISOString() }, words.day(round.startsAt))]), ...words.about(event),
          ...(event.page ? [el(doc, 'a', { href: event.page, target: '_blank', rel: 'noopener noreferrer' }, t('Tournament website', 'موقع البطولة'))] : []));
        // An open list must not be rebuilt while somebody reads it.
        const key = page.rounds.map(({ id, state }) => id + state).join();
        if (key !== filled) {
          filled = key;
          rounds.replaceChildren(...page.rounds.map(({ id, number, state }) => el(doc, 'option', { value: id }, words.round(number) + (state === 'live' ? ` ● ${t('live', 'مباشر')}` : ''))));
          rounds.value = round.id;
        }
        boards.show(page);
        letters.hidden = view === 'table' || games.length <= SEARCHED;
      }
      boards.list.hidden = view === 'table';
      table.hidden = view === 'boards';
      const left = boards.find(letters.hidden ? '' : letters.value);
      const say = trouble && !page ? words.trouble(trouble)
        : !page ? t('Loading…', 'جارٍ التحميل…')
        : view === 'table' ? (earlier === 'loading' ? t('Adding up the rounds…', 'جارٍ جمع الجولات…') : earlier === 'failed' ? t('The earlier rounds did not load. Press Standings again.', 'تعذّر تحميل الجولات السابقة. اضغط «الترتيب» مرة أخرى.') : '')
        : trouble ? words.trouble(trouble)
        : page.round.state === 'soon' ? t('This round has not begun. The moves appear here by themselves.', 'لم تبدأ هذه الجولة بعد. ستظهر النقلات هنا وحدها.')
        : !left ? t('No player here has this name.', 'لا يوجد هنا لاعب بهذا الاسم.') : '';
      if (note.textContent !== say) note.textContent = say;
      if (view === 'table') drawTable();
    };

    function drawTable(): void {
      const known = page && Array.isArray(earlier) ? standings([...earlier, ...page.games]) : [];
      table.replaceChildren(...(known.length ? [
        el(doc, 'table', {}, el(doc, 'thead', {}, el(doc, 'tr', {}, ...['#', t('Player', 'اللاعب'), t('Points', 'النقاط'), t('Games', 'المباريات')].map((name) => el(doc, 'th', { scope: 'col' }, name)))),
          el(doc, 'tbody', {}, ...known.map(({ player, points, played }, i) => el(doc, 'tr', {}, el(doc, 'td', {}, String(i + 1)),
            el(doc, 'td', {}, el(doc, 'span', { class: 'watch-seat' }, ...words.player(player))), el(doc, 'td', {}, el(doc, 'strong', { dir: 'ltr' }, String(points).replace(/^0\.5$/, '½').replace('.5', '½'))), el(doc, 'td', {}, String(played)))))),
        el(doc, 'p', { class: 'cast-hint' }, t('Added up from the electronic boards: one point for a win, half for a draw.', 'محسوب من الرقع الإلكترونية: نقطة للفوز ونصف نقطة للتعادل.')),
      ] : Array.isArray(earlier) ? [el(doc, 'p', { class: 'cast-hint' }, t('No game has finished yet.', 'لم تنتهِ أي مباراة بعد.'))] : []));
    }
    tearDown = () => boards.dispose();
    draw();
  }

  /** The rounds before this one, asked for one after the other so as not to press the boards. */
  async function readTable(): Promise<void> {
    if (!page || earlier === 'loading' || Array.isArray(earlier)) return;
    earlier = 'loading';
    draw();
    const found: BroadcastGame[] = [];
    try {
      for (const { id, number } of page.rounds) {
        if (number >= page.round.number) break;
        found.push(...(await api.round(id)).games);
        if (disposed) return;
      }
      earlier = found;
    } catch { earlier = 'failed'; }
    if (!disposed) draw();
  }

  build();
  const stop = followRound(win, api, roundId, (next) => { page = next; trouble = null; draw(); }, (error) => { trouble = error; draw(); });
  const offLocale = i18n.onLocaleChange(() => { tearDown(); build(); });
  return {
    dispose(): void {
      disposed = true;
      stop();
      offLocale();
      tearDown();
      root.replaceChildren();
    },
  };
}
