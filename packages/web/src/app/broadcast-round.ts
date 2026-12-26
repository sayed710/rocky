import type { I18nManager } from '../i18n/manager.js';
import { broadcastPath, eventPage, followRound, roundPage, standings, type BroadcastGame, type EventPage, type RoundPage } from './broadcast-api.js';
import { broadcastBoards } from './broadcast-boards.js';
import { broadcastWords } from './broadcast-words.js';
import { el } from './dom.js';
import { goTo } from './router.js';

/** With fewer boards there is nothing to look for. */
const SEARCHED = 8;

/** One round of a tournament: all its boards as they are played, the other rounds and sections, and the points so far. */
export function mountBroadcastRound({ doc, root, i18n, roundId }: { readonly doc: Document; readonly root: HTMLElement; readonly i18n: I18nManager; readonly roundId: string }) {
  const win = doc.defaultView!;
  const words = broadcastWords(doc, i18n), { t } = words;
  let page: RoundPage | null = null;
  let event: EventPage | null = null;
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
    const choice = (name: string): HTMLSelectElement => el(doc, 'select', { 'aria-label': name, dir: 'auto' });
    const rounds = choice(t('Round', 'الجولة')), sections = choice(t('Section', 'القسم'));
    const letters = el(doc, 'input', { type: 'search', maxlength: '60', autocomplete: 'off', placeholder: t('Player name', 'اسم اللاعب'), 'aria-label': t('Find a player', 'ابحث عن لاعب') });
    const tab = (name: string, which: typeof view): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button' }, name);
      made.addEventListener('click', () => { view = which; if (which === 'table') void readTable(); draw(); });
      return made;
    };
    const boardsTab = tab(t('Boards', 'الرقع'), 'boards'), tableTab = tab(t('Standings', 'الترتيب'), 'table');
    const tools = el(doc, 'div', { class: 'cast-tools' }, el(doc, 'div', { class: 'watch-tabs', role: 'group' }, boardsTab, tableTab), rounds, sections, letters);
    const note = el(doc, 'div', { class: 'watch-note', role: 'status' });
    const table = el(doc, 'div', { class: 'cast-table' });
    root.replaceChildren(el(doc, 'p', { class: 'endgame-place' }, el(doc, 'a', { href: '/broadcasts', 'data-route': 'broadcasts' }, t('All tournaments', 'كل البطولات'))),
      title, about, tools, note, boards.list, table, words.credit());

    rounds.addEventListener('change', () => goTo(win, broadcastPath(rounds.value)));
    sections.addEventListener('change', async () => {
      sections.disabled = true;
      try {
        const { openRound, rounds: [first] } = await eventPage(sections.value);
        if (!disposed && (openRound ?? first)) goTo(win, broadcastPath(openRound ?? first!.id));
      } catch (error) {
        trouble = error;
        sections.disabled = false;
        draw();
      }
    });
    letters.addEventListener('input', () => draw());

    let filled = '';
    draw = () => {
      boardsTab.setAttribute('aria-pressed', String(view === 'boards'));
      tableTab.setAttribute('aria-pressed', String(view === 'table'));
      tools.hidden = !page;
      if (page) {
        const { event: tour, round, games } = page;
        title.replaceChildren(el(doc, 'bdi', {}, tour.name));
        about.replaceChildren(...(round.state === 'live' ? [el(doc, 'span', { class: 'cast-live' }, t('Live', 'مباشر'))] : []), ...words.about(tour),
          ...(tour.table ? [el(doc, 'a', { href: tour.table, target: '_blank', rel: 'noopener noreferrer' }, t('Official table', 'الترتيب الرسمي'))] : []));
        // An open list must not be rebuilt while somebody reads it.
        const all = event?.rounds.length ? event.rounds : [round], key = all.map(({ id, name, state }) => id + name + state).join();
        if (key !== filled) {
          filled = key;
          rounds.replaceChildren(...all.map(({ id, name, state }) => el(doc, 'option', { value: id }, words.round(name) + (state === 'live' ? ` ● ${t('live', 'مباشر')}` : ''))));
          rounds.value = round.id;
          sections.replaceChildren(...page.sections.map(({ id, name }) => el(doc, 'option', { value: id }, name)));
          sections.value = tour.id;
        }
        sections.hidden = page.sections.length < 2;
        boards.show(page);
        letters.hidden = view === 'table' || games.length <= SEARCHED;
      }
      boards.list.hidden = view === 'table';
      table.hidden = view === 'boards';
      const left = boards.find(letters.hidden ? '' : letters.value);
      const { round, games } = page ?? {};
      const say = trouble && !page ? words.trouble(trouble)
        : !page ? t('Loading…', 'جارٍ التحميل…')
        : view === 'table' ? (earlier === 'loading' ? t('Adding up the rounds…', 'جارٍ جمع الجولات…') : earlier === 'failed' ? t('The earlier rounds did not load. Press Standings again.', 'تعذّر تحميل الجولات السابقة. اضغط «الترتيب» مرة أخرى.') : '')
        : trouble ? words.trouble(trouble)
        : round!.state === 'soon' && round!.startsAt ? t(`Starts ${words.day(round!.startsAt)} at ${words.hour(round!.startsAt)}, your time. ${games!.length ? 'The moves' : 'The boards'} appear here by themselves.`,
          `تبدأ ${words.day(round!.startsAt)} الساعة ${words.hour(round!.startsAt)} بتوقيتك. ستظهر ${games!.length ? 'النقلات' : 'الرقع'} هنا وحدها.`)
        : !games!.length ? t('The pairings are not known yet.', 'لم تُعلن المواجهات بعد.')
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
        el(doc, 'p', { class: 'cast-hint' }, t('Added up from the broadcast boards: one point for a win, half for a draw.', 'محسوب من الرقع المنقولة: نقطة للفوز ونصف نقطة للتعادل.')),
      ] : Array.isArray(earlier) ? [el(doc, 'p', { class: 'cast-hint' }, t('No game has finished yet.', 'لم تنتهِ أي مباراة بعد.'))] : []));
    }
    tearDown = () => boards.dispose();
    draw();
  }

  /** The rounds before this one, asked for one after the other so as not to press the broadcaster. */
  async function readTable(): Promise<void> {
    if (!page || earlier === 'loading' || Array.isArray(earlier)) return;
    earlier = 'loading';
    draw();
    const found: BroadcastGame[] = [];
    try {
      event ??= await eventPage(page.event.id);
      for (const { id } of event.rounds.slice(0, Math.max(0, event.rounds.findIndex((round) => round.id === roundId)))) {
        found.push(...(await roundPage(id)).games);
        if (disposed) return;
      }
      earlier = found;
    } catch { earlier = 'failed'; }
    if (!disposed) draw();
  }

  async function heard(next: RoundPage): Promise<void> {
    const first = !page;
    page = next;
    trouble = null;
    draw();
    if (!first && event) return;
    try {
      event = await eventPage(next.event.id);
      if (disposed) return;
      if (view === 'table') void readTable();
      draw();
    } catch { /* this round is enough, and the next look asks again */ }
  }

  build();
  const stop = followRound(win, roundId, (next) => void heard(next), (error) => { trouble = error; draw(); });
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
