import type { I18nManager } from '../i18n/manager.js';
import { broadcastPath, broadcastsNow, findBroadcasts, followRound, pastBroadcasts, type BroadcastEntry, type Listing } from './broadcast-api.js';
import { broadcastBoards } from './broadcast-boards.js';
import { broadcastWords } from './broadcast-words.js';
import { el } from './dom.js';

/** Boards of the greatest event that is on now. */
const SHOWN_BOARDS = 4;
/** Coming events shown before the rest is asked for. */
const SOON = 12;

/** Every real tournament that can be followed: now, soon and finished. */
export function mountBroadcastList({ doc, root, i18n }: { readonly doc: Document; readonly root: HTMLElement; readonly i18n: I18nManager }) {
  const words = broadcastWords(doc, i18n), { t } = words;
  let now: Awaited<ReturnType<typeof broadcastsNow>> | null = null;
  let past: BroadcastEntry[] = [];
  let next: number | null = null;
  let all = false;
  let wanted = '';
  let asked = 0;
  let disposed = false;
  let leave = (): void => {};

  function row({ event, round }: BroadcastEntry): HTMLElement {
    const when = round.state === 'live' ? [el(doc, 'span', { class: 'cast-live' }, t('Live', 'مباشر'))]
      : round.startsAt === null ? [] : [el(doc, 'time', { datetime: new Date(round.startsAt).toISOString() }, round.state === 'soon' ? words.hour(round.startsAt) : words.day(round.startsAt))];
    return el(doc, 'li', {}, el(doc, 'a', { class: `cast-event${event.tier >= 5 ? ' is-great' : ''}`, href: broadcastPath(round.id), 'data-route': 'broadcast' },
      el(doc, 'span', { class: 'cast-when' }, ...when), el(doc, 'span', { class: 'cast-what' }, el(doc, 'strong', {}, el(doc, 'bdi', {}, event.name)),
        el(doc, 'small', {}, el(doc, 'bdi', {}, words.round(round.name)), ...words.about(event)))));
  }
  const rows = (entries: readonly BroadcastEntry[]): HTMLElement => el(doc, 'ul', { class: 'cast-events' }, ...entries.map(row));
  const button = (text: string, run: () => void): HTMLButtonElement => {
    const made = el(doc, 'button', { type: 'button', class: 'button' }, text);
    made.addEventListener('click', run);
    return made;
  };

  const results = el(doc, 'div', { class: 'cast-results' });
  const note = el(doc, 'div', { class: 'watch-note', role: 'status' });
  const field = el(doc, 'input', { type: 'search', maxlength: '80', autocomplete: 'off' });
  const go = el(doc, 'button', { type: 'submit', class: 'button' });
  const form = el(doc, 'form', { class: 'cast-find', role: 'search' }, field, go);
  form.addEventListener('submit', (event) => { event.preventDefault(); void find(field.value.trim()); });
  // The cross inside the field empties it without a submit.
  field.addEventListener('search', () => { if (!field.value.trim() && wanted) void find(''); });

  function say(text: string, again?: () => void): void {
    note.replaceChildren(...(text ? [el(doc, 'p', {}, text)] : []), ...(again ? [button(t('Try again', 'حاول مرة أخرى'), again)] : []));
  }

  /** The greatest event being played, with its first boards moving. */
  function stage({ event, round }: BroadcastEntry): HTMLElement {
    const boards = broadcastBoards(doc, words, SHOWN_BOARDS);
    const part = el(doc, 'section', { class: 'cast-stage' },
      el(doc, 'div', { class: 'cast-stage-head' }, el(doc, 'span', { class: 'cast-live' }, t('Live', 'مباشر')), el(doc, 'h3', {}, el(doc, 'bdi', {}, event.name)),
        el(doc, 'a', { class: 'button primary', href: broadcastPath(round.id), 'data-route': 'broadcast' }, t('All boards', 'كل الرقع'))),
      boards.list);
    // Without its boards the event still stands there with its link.
    const stop = followRound(doc.defaultView!, round.id, boards.show, () => {});
    leave = () => { stop(); boards.dispose(); };
    return part;
  }

  function draw(): void {
    leave();
    leave = () => {};
    field.placeholder = t('Tournament name', 'اسم البطولة');
    field.setAttribute('aria-label', t('Find a tournament', 'ابحث عن بطولة'));
    go.textContent = t('Search', 'بحث');
    const more = (run: () => void): HTMLButtonElement => button(t('Show more', 'اعرض المزيد'), run);
    const finished = past.length ? [rows(past), ...(next === null ? [] : [more(() => void older())])] : [];
    if (wanted) {
      results.replaceChildren(el(doc, 'h3', {}, t('Results', 'النتائج')), ...finished);
      return;
    }
    if (!now) { results.replaceChildren(); return; }
    const [greatest] = now.live;
    const days = new Map<string, BroadcastEntry[]>();
    for (const entry of all ? now.soon : now.soon.slice(0, SOON)) {
      const day = words.day(entry.round.startsAt!);
      days.set(day, [...days.get(day) ?? [], entry]);
    }
    results.replaceChildren(
      ...(greatest ? [stage(greatest)] : []),
      ...(now.live.length > 1 ? [el(doc, 'h3', {}, t('Also live', 'مباشر الآن أيضًا')), rows(now.live.slice(1))] : []),
      ...(days.size ? [el(doc, 'h3', {}, t('Coming up', 'قريبًا')), el(doc, 'p', { class: 'cast-hint' }, t('Times are in your own time zone.', 'المواعيد بتوقيتك المحلي.'))] : []),
      ...[...days].flatMap(([day, entries]) => [el(doc, 'h4', {}, day), rows(entries)]),
      ...(!all && now.soon.length > SOON ? [more(() => { all = true; draw(); })] : []),
      ...(finished.length ? [el(doc, 'h3', {}, t('Finished', 'انتهت')), ...finished] : []),
      words.credit());
  }

  async function load(ask: () => Promise<Listing>, again: () => void): Promise<void> {
    const mine = ++asked;
    say(t('Loading…', 'جارٍ التحميل…'));
    try {
      const page = await ask();
      if (disposed || mine !== asked) return;
      past = [...past, ...page.entries];
      next = page.next;
      say(wanted && !past.length ? t('No tournament has this name. Try fewer words.', 'لا توجد بطولة بهذا الاسم. جرّب كلمات أقل.') : '');
    } catch (error) {
      if (disposed || mine !== asked) return;
      say(words.trouble(error), again);
    }
    draw();
  }
  function start(): Promise<void> {
    return load(async () => { now = await broadcastsNow(); return now.over; }, () => void start());
  }
  function older(): Promise<void> { return load(() => pastBroadcasts(next!), () => void older()); }
  function find(name: string): Promise<void> {
    wanted = name;
    past = [];
    next = null;
    draw();
    // The search answers one page, which is more than anyone reads.
    return name ? load(async () => ({ ...await findBroadcasts(name), next: null }), () => void find(name)) : start();
  }

  root.replaceChildren(form, note, results);
  void start();
  const offLocale = i18n.onLocaleChange(draw);
  return {
    dispose(): void {
      disposed = true;
      leave();
      offLocale();
      root.replaceChildren();
    },
  };
}
