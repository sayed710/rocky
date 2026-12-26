import type { BroadcastsApi } from '../api/broadcasts.js';
import type { BroadcastEntry } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { broadcastPath, followRound, linkedTournament } from './broadcast-api.js';
import { broadcastBoards } from './broadcast-boards.js';
import { broadcastWords } from './broadcast-words.js';
import { el } from './dom.js';
import { goTo } from './router.js';

/** Boards of the tournament at the top. */
const SHOWN_BOARDS = 4;
/** Tournaments shown before the rest is asked for. */
const PAGE = 15;

/** Letters without their marks, so "Malmo" finds "Malmö". */
const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Every tournament that can be followed: now, soon and finished. */
export function mountBroadcastList({ doc, root, api, i18n }: { readonly doc: Document; readonly root: HTMLElement; readonly api: BroadcastsApi; readonly i18n: I18nManager }) {
  const words = broadcastWords(doc, i18n), { t } = words, win = doc.defaultView!;
  let all: readonly BroadcastEntry[] | null = null;
  let shown = PAGE;
  let disposed = false;
  let leave = (): void => {};

  const liveTag = (): HTMLElement => el(doc, 'span', { class: 'cast-live' }, t('Live', 'مباشر'));
  const dayOf = ({ startsAt }: BroadcastEntry['round']): HTMLElement[] =>
    (startsAt === null ? [] : [el(doc, 'time', { datetime: new Date(startsAt).toISOString() }, words.day(startsAt))]);
  const row = ({ event, round }: BroadcastEntry): HTMLElement => el(doc, 'li', {}, el(doc, 'a', { class: 'cast-event', href: broadcastPath(round.id), 'data-route': 'broadcast' },
    el(doc, 'span', { class: 'cast-when' }, ...(round.state === 'live' ? [liveTag()] : dayOf(round))),
    el(doc, 'span', { class: 'cast-what' }, el(doc, 'strong', {}, el(doc, 'bdi', {}, event.name)), el(doc, 'small', {}, el(doc, 'span', {}, words.round(round.number)), ...words.about(event)))));
  const rows = (entries: readonly BroadcastEntry[]): HTMLElement => el(doc, 'ul', { class: 'cast-events' }, ...entries.map(row));

  const results = el(doc, 'div', { class: 'cast-results' });
  const note = el(doc, 'div', { class: 'watch-note', role: 'status' });
  const field = el(doc, 'input', { type: 'search', maxlength: '200', autocomplete: 'off' });
  const form = el(doc, 'form', { class: 'cast-find', role: 'search' }, field);
  form.addEventListener('submit', (event) => event.preventDefault());
  field.addEventListener('input', () => {
    // A link of the boards opens its tournament, also one no organiser has told us about.
    const linked = linkedTournament(field.value);
    if (linked) { goTo(win, broadcastPath(linked)); return; }
    shown = PAGE;
    draw();
  });

  /** One tournament with its first boards, moving while it is played. */
  function stage({ event, round }: BroadcastEntry): HTMLElement {
    const boards = broadcastBoards(doc, words, SHOWN_BOARDS);
    const part = el(doc, 'section', { class: 'cast-stage' },
      el(doc, 'div', { class: 'cast-stage-head' }, ...(round.state === 'live' ? [liveTag()] : dayOf(round)), el(doc, 'h3', {}, el(doc, 'bdi', {}, event.name)),
        el(doc, 'a', { class: 'button primary', href: broadcastPath(round.id), 'data-route': 'broadcast' }, t('All boards', 'كل الرقع'))),
      boards.list);
    // Without its boards the tournament still stands there with its link.
    const stop = followRound(win, api, round.id, boards.show, () => {});
    leave = () => { stop(); boards.dispose(); };
    return part;
  }

  let top: { readonly id: string; readonly part: HTMLElement } | null = null;
  function draw(): void {
    field.placeholder = t('Tournament, city or a LiveChess link', 'بطولة أو مدينة أو رابط LiveChess');
    field.setAttribute('aria-label', t('Find a tournament', 'ابحث عن بطولة'));
    form.hidden = !all;
    if (!all) return;
    const wanted = plain(field.value.trim()).split(/\s+/).filter(Boolean);
    const found = all.filter(({ event: { name, place, country } }) => {
      const text = plain(`${name} ${place} ${country} ${country && words.country(country)}`);
      return wanted.every((word) => text.includes(word));
    });
    const inState = (state: BroadcastEntry['round']['state']): BroadcastEntry[] => found.filter(({ round }) => round.state === state);
    const live = inState('live'), soon = inState('soon'), over = inState('over');
    const first = wanted.length ? undefined : live[0] ?? over[0];
    if (top?.id !== first?.round.id) {
      leave();
      leave = () => {};
      top = first ? { id: first.round.id, part: stage(first) } : null;
    }
    const section = (name: string, entries: readonly BroadcastEntry[]): HTMLElement[] => (entries.length ? [el(doc, 'h3', {}, name), rows(entries)] : []);
    const rest = over.filter((entry) => entry !== first);
    const more = el(doc, 'button', { type: 'button', class: 'button' }, t('Show more', 'اعرض المزيد'));
    more.addEventListener('click', () => { shown += PAGE; draw(); });
    note.replaceChildren(...(found.length ? live.length || wanted.length ? [] : [el(doc, 'p', {}, t('No tournament is being played right now. This was the latest:', 'لا توجد بطولة تُلعب في هذه اللحظة. هذه آخر واحدة:'))]
      : [el(doc, 'p', {}, all.length ? t('No tournament has this name. Try fewer letters.', 'لا توجد بطولة بهذا الاسم. جرّب حروفًا أقل.') : t('No tournament was found.', 'لم نجد أي بطولة.'))]));
    results.replaceChildren(...(top ? [top.part] : []),
      ...section(first ? t('Also live', 'مباشر الآن أيضًا') : t('Live', 'مباشر'), live.filter((entry) => entry !== first)),
      ...section(t('Coming up', 'قريبًا'), soon), ...section(t('Finished', 'انتهت'), rest.slice(0, shown)), ...(rest.length > shown ? [more] : []));
  }

  async function load(): Promise<void> {
    note.replaceChildren(el(doc, 'p', {}, t('Loading…', 'جارٍ التحميل…')));
    try {
      const { broadcasts } = await api.list();
      if (disposed) return;
      all = broadcasts;
      draw();
    } catch (error) {
      if (disposed) return;
      const again = el(doc, 'button', { type: 'button', class: 'button' }, t('Try again', 'حاول مرة أخرى'));
      again.addEventListener('click', () => void load());
      note.replaceChildren(el(doc, 'p', {}, words.trouble(error)), again);
    }
  }

  root.replaceChildren(form, note, results);
  draw();
  void load();
  const offLocale = i18n.onLocaleChange(() => { top = null; leave(); leave = () => {}; draw(); });
  return {
    dispose(): void {
      disposed = true;
      leave();
      offLocale();
      root.replaceChildren();
    },
  };
}
