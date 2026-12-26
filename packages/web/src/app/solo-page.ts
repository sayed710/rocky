import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import type { BoardNote } from '../ui/board-view.js';
import { GRADE_COLORS, gradeMark } from '../ui/grade-mark.js';
import { mountBoard } from './board.js';
import { el } from './dom.js';
import { moveAudio } from './move-sounds.js';
import {
  captures, countPieces, dayBoard, levelBoard, MOST_LEVELS, pieceAt, rushBoard, SOLO_MODES, soloFen, soloPath, solution, squareName, squareOf, take,
  type Capture, type SoloBoard, type SoloMode, type SoloRole,
} from './solo-chess.js';
import { clearedDay, clearedLevel, daysRunning, openLevel, readSolo, rushed } from './solo-progress.js';
import { localDay } from './training-day.js';

export interface SoloOptions { readonly doc: Document; readonly root: HTMLElement; readonly i18n: I18nManager; readonly mode: SoloMode }

const RUSH_MS = 180_000;
/** What leaving a board out costs. */
const SKIP_MS = 10_000;
const NEXT_MS = 450;
const TICK_MS = 200;
/** Levels in one row of the ladder. */
const ROW = 10;
const NAMES: Readonly<Record<SoloRole, readonly [ar: string, en: string]>> = { p: ['البيدق', 'Pawn'], n: ['الحصان', 'Knight'], b: ['الفيل', 'Bishop'], r: ['الرخ', 'Rook'], q: ['الوزير', 'Queen'], k: ['الملك', 'King'] };

/** Solo chess (ADR-0198): clear the board until one piece is left, by levels, by the day, or against the clock. */
export function mountSolo({ doc, root: page, i18n, mode }: SoloOptions) {
  const win = doc.defaultView!;
  const rush = mode === 'rush';
  page.classList.toggle('is-rush', rush);
  const sounds = moveAudio(win);
  /** The day of the board. A link from a friend may name another one, a day ahead at most: theirs may have begun already. */
  let day = localDay();
  const asked = Number(new URLSearchParams(win.location.search).get('day'));
  const lent = mode === 'today' && Number.isInteger(asked) && asked > 0 && asked <= day + 1 && asked !== day;
  if (lent) day = asked;
  /** The boards since the start, the first one as it was given. */
  let trail: readonly SoloBoard[] = [];
  let last: Capture | null = null;
  let helped = false;
  let hint: Capture | null = null;
  /** The player asked for help where there is none any more. */
  let hopeless = false;
  let copied = '';
  let level = 1;
  /** Against the clock: when it ends, or null before and after. */
  let ends: number | null = null;
  let seed = 0;
  let solved = 0;
  let finished = false;
  /** The best before this round. */
  let toBeat = 0;
  let timer: number | undefined;
  let clock: number | undefined;
  let draw = (): void => {};
  let drawClock = (): void => {};
  let tearDown = (): void => {};

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;
  const board = (): SoloBoard => trail.at(-1)!;
  const cleared = (): boolean => countPieces(board()) === 1;
  const stuck = (): boolean => !cleared() && captures(board()).length === 0;
  const playing = (): boolean => (!rush || (ends !== null && win.performance.now() < ends)) && !cleared();
  const nameOf = (square: number): string => { const { role } = pieceAt(board(), square)!; return NAMES[role][ar() ? 0 : 1]; };

  function put(next: SoloBoard): void {
    trail = [next];
    last = hint = null;
    helped = hopeless = false;
    copied = '';
  }
  function goTo(next: number): void {
    level = Math.min(MOST_LEVELS, Math.max(1, next));
    win.history.replaceState(win.history.state, '', `/solo?level=${level}`);
    put(levelBoard(level));
    draw();
  }
  function play(uci: string): void {
    const way: Capture = [squareOf(uci.slice(0, 2)), squareOf(uci.slice(2, 4))];
    if (!playing() || !captures(board()).some(([from, to]) => from === way[0] && to === way[1])) return;
    trail = [...trail, take(board(), way)];
    last = way;
    hint = null;
    hopeless = false;
    copied = '';
    void sounds.play('x', cleared() && !rush ? 'brilliant' : '');
    if (cleared()) settle();
    draw();
  }
  function settle(): void {
    if (mode === 'levels') clearedLevel(win, level, helped);
    if (mode === 'today' && !lent) clearedDay(win, day);
    if (!rush) return;
    solved++;
    rushed(win, solved);
    timer = win.setTimeout(() => { if (ends !== null) { put(rushBoard(seed, solved)); draw(); } }, NEXT_MS);
  }
  function back(places: number): void {
    trail = trail.slice(0, Math.max(1, places));
    last = hint = null;
    hopeless = false;
    copied = '';
    draw();
  }
  function help(): void {
    helped = true;
    const way = solution(board());
    hopeless = way === null;
    hint = way?.[0] ?? null;
    draw();
  }
  /** Back to the latest board that can still be cleared: those before it could be as well. */
  function rescue(): void {
    const lost = new Set<SoloBoard>();
    back(trail.filter((one) => solution(one, lost) !== null).length);
  }

  function startRush(): void {
    win.clearTimeout(timer);
    seed = Math.floor(Math.random() * 1e6);
    solved = 0;
    finished = false;
    toBeat = readSolo(win).rush;
    ends = win.performance.now() + RUSH_MS;
    put(rushBoard(seed, 0));
    win.clearInterval(clock);
    clock = win.setInterval(tick, TICK_MS);
    draw();
  }
  function tick(): void {
    if (ends === null || win.performance.now() < ends) { drawClock(); return; }
    win.clearInterval(clock);
    win.clearTimeout(timer);
    ends = null;
    finished = true;
    draw();
  }
  function skip(): void {
    tick();
    if (ends === null) return;
    ends -= SKIP_MS;
    seed++;
    put(rushBoard(seed, solved));
    draw();
    tick();
  }

  function share(): void {
    const link = win.location.origin + (mode === 'today' ? `/solo/today?day=${day}` : `/solo?level=${level}`);
    void Promise.resolve(win.navigator.clipboard?.writeText(link) ?? Promise.reject(new Error('no clipboard'))).then(
      () => { copied = t('The link is copied. Your friend gets the same board.', 'نُسخ الرابط. ستظهر لصديقك اللوحة نفسها.'); },
      () => { copied = link; },
    ).then(() => draw());
  }

  function build(): void {
    const button = (text: string, act: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls }, text);
      made.addEventListener('click', act);
      return made;
    };
    const boardEl = el(doc, 'section', { id: 'solo-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });
    const modes: Record<SoloMode, string> = { levels: t('Levels', 'المستويات'), today: t('Today’s board', 'لوحة اليوم'), rush: t('3 minutes', '3 دقائق') };
    const tabs = el(doc, 'nav', { class: 'watch-tabs solo-tabs', 'aria-label': t('Solo chess', 'شطرنج فردي') }, ...SOLO_MODES.map((one) =>
      el(doc, 'a', { href: soloPath(one), 'data-route': 'solo', ...(one === mode ? { 'aria-current': 'page' } : {}) }, modes[one])));

    const figure = (name: string): readonly [HTMLElement, HTMLElement] => { const value = el(doc, 'dd'); return [el(doc, 'div', {}, el(doc, 'dt', {}, name), value), value]; };
    const names = rush ? [t('Time left', 'الوقت الباقي'), t('Cleared', 'أنهيتها'), t('Your best', 'أفضل نتيجة')]
      : [mode === 'levels' ? t('Level', 'المستوى') : t('Days in a row', 'أيام متتالية'), t('Pieces left', 'القطع الباقية'), mode === 'levels' ? t('Cleared', 'أنهيتها') : t('Days cleared', 'أيام أنهيتها')];
    const figures = names.map(figure);
    const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' }, gradeMark(doc, 'best'));
    const title = el(doc, 'strong'), said = el(doc, 'p', { role: 'status' });

    const undo = button(t('Take back', 'تراجع'), () => back(trail.length - 1));
    const again = button(t('Start again', 'من البداية'), () => back(1));
    const hinted = button(t('Hint', 'تلميح'), help);
    const saved = button(t('Take me back to where it was possible', 'ارجع بي إلى حيث كان الحل ممكنًا'), rescue, 'button primary');
    const next = button(t('Next level', 'المستوى التالي'), () => goTo(level + 1), 'button primary');
    const sent = button(t('Share', 'شاركها'), share);
    const start = button('', startRush, 'button primary');
    const pass = button(t('Leave it out, −10 s', 'تجاوزها، −10 ث'), skip);
    const onward = el(doc, 'a', { class: 'button primary', href: '/solo', 'data-route': 'solo' }, t('Go on with the levels', 'أكمل المستويات'));
    const actions = el(doc, 'div', { class: 'rg-actions solo-actions' }, start, saved, next, onward, undo, again, hinted, pass, sent);

    const ladder = el(doc, 'ol', { class: 'solo-ladder' });
    const row = el(doc, 'div', { class: 'solo-levels', role: 'group', 'aria-label': modes.levels }, button('‹', () => goTo(level - ROW)), ladder, button('›', () => goTo(level + ROW)));
    row.firstElementChild!.setAttribute('aria-label', t('Ten levels back', 'عشرة مستويات للخلف'));
    row.lastElementChild!.setAttribute('aria-label', t('Ten levels on', 'عشرة مستويات للأمام'));
    row.hidden = mode !== 'levels';

    const rule = (...inside: (Node | string)[]): HTMLElement => el(doc, 'li', {}, ...inside);
    const rules = el(doc, 'section', { class: 'solo-rules' }, el(doc, 'h2', {}, t('How it goes', 'طريقة اللعب')), el(doc, 'ul', {},
      rule(t('All the pieces are yours, and every move must take one of them.', 'كل القطع لك، ويجب أن تأخذ كل نقلة قطعة منها.')),
      rule(t('A piece may take twice. ', 'تأخذ القطعة مرتين على الأكثر. '), el(doc, 'span', { class: 'cb-note', 'aria-hidden': 'true' }, '1'), t(' means once more; a black piece stays where it is.', ' تعني مرة واحدة باقية، والقطعة السوداء لا تتحرك بعدها.')),
      rule(t('The king is never taken, so where there is one it is the last piece.', 'لا يؤخذ الملك أبدًا، فإن وُجد فهو آخر قطعة.')),
      rule(t('One piece left: you did it.', 'بقيت قطعة واحدة؟ أنهيتها.'))));

    page.replaceChildren(boardEl, feedback, el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Solo chess', 'شطرنج فردي') },
      el(doc, 'h1', { id: 'solo-title' }, t('Solo chess', 'شطرنج فردي')), tabs, el(doc, 'dl', { class: 'learn-counts' }, ...figures.map(([box]) => box)),
      el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, badge, title), said), actions, row, rules));

    const ways = (from: Square): Square[] => captures(board()).filter(([one]) => squareName(one) === from).map(([, to]) => squareName(to));
    const mounted = mountBoard({ boardEl, feedbackEl: feedback }, { i18n, playerColor: 'white', onMove: play, oracle: { setPosition: () => {}, destinations: ways } });

    function paint(): void {
      mounted.setInputEnabled(playing());
      const one = t('One move left.', 'باقي لها نقلة واحدة.'), none = t('No move left.', 'لا نقلات باقية لها.');
      mounted.view.setNotes(new Map([...board()].flatMap((_, square): [Square, BoardNote][] => {
        const left = pieceAt(board(), square)?.left;
        return left === 1 ? [[squareName(square), { mark: '1', words: one }]] : left === 0 ? [[squareName(square), { mark: '', words: none }]] : [];
      })));
      mounted.setPosition(soloFen(board()));
      if (hint) mounted.view.setReviewSuggestion(squareName(hint[0]) + squareName(hint[1]));
      else if (last) mounted.view.showVerdict(squareName(last[0]) + squareName(last[1]), cleared() ? 'best' : '', cleared() ? GRADE_COLORS['best']! : 'var(--last)', false);
    }

    function told(): readonly [string, string] {
      if (copied) return [title.textContent ?? '', copied];
      if (rush && finished) return [t(`${solved} cleared`, `أنهيت ${solved}`), solved > toBeat ? t('A new best!', 'رقم جديد لك!') : t(`Your best is ${toBeat}.`, `أفضل نتيجة لك ${toBeat}.`)];
      if (rush && ends === null) return [t('Ready?', 'جاهز؟'), t('Clear as many boards as you can in three minutes. They grow as you go.', 'أنهِ أكبر عدد من اللوحات في ثلاث دقائق. وتكبر كلما تقدمت.')];
      if (cleared()) return [t('Cleared!', 'أنهيتها!'), rush ? t('The next one is coming.', 'التالية في الطريق.') : lent ? t('That was the board your friend sent.', 'هذه هي اللوحة التي أرسلها صديقك.') : mode === 'today' ? t('A new board comes tomorrow.', 'لوحة جديدة غدًا.')
        : helped ? t('With a hint this time. Try it later without one.', 'بمساعدة هذه المرة. جرّبها لاحقًا وحدك.') : t('All by yourself.', 'وحدك دون أي مساعدة.')];
      const pieces = countPieces(board());
      if (hopeless) return [t('This cannot be cleared any more', 'لم يعد لها حل من هنا'), t('One of the last moves closed the way.', 'إحدى النقلات الأخيرة أغلقت الطريق.')];
      if (stuck()) return [t('No more moves', 'لا نقلات أخرى'), t(`${pieces} pieces are left. Take a move back, or start again.`, `بقيت قطع عددها ${pieces}. تراجع عن نقلة أو ابدأ من جديد.`)];
      if (hint) return [t('Hint', 'تلميح'), t(`${nameOf(hint[0])} on ${ltr(squareName(hint[0]))} takes on ${ltr(squareName(hint[1]))}.`, `${nameOf(hint[0])} على ${ltr(squareName(hint[0]))} يأخذ على ${ltr(squareName(hint[1]))}.`)];
      if (last) return [t(`${pieces} pieces left`, `القطع الباقية ${pieces}`), ''];
      return [t('Take until one piece is left', 'خذ القطع حتى تبقى واحدة'), t('There is always a way.', 'لكل لوحة حل دائمًا.')];
    }

    function drawLadder(): void {
      if (mode !== 'levels') return;
      const known = readSolo(win), first = Math.floor((level - 1) / ROW) * ROW + 1;
      const focused = ladder.contains(doc.activeElement);
      ladder.replaceChildren(...Array.from({ length: Math.min(ROW, MOST_LEVELS - first + 1) }, (_, i) => {
        const number = first + i, how = known.clean.has(number) ? 'is-clean' : known.done.has(number) ? 'is-done' : '';
        const word = { 'is-clean': t('cleared', 'أنهيته'), 'is-done': t('cleared with a hint', 'أنهيته بتلميح'), '': t('not cleared yet', 'لم تنهه بعد') }[how];
        const made = button(String(number), () => goTo(number), how);
        made.setAttribute('aria-label', `${t('Level', 'المستوى')} ${number}: ${word}`);
        if (number === level) made.setAttribute('aria-current', 'step');
        return el(doc, 'li', {}, made);
      }));
      if (focused) ladder.querySelector<HTMLElement>('[aria-current]')?.focus({ preventScroll: true });
      (row.firstElementChild as HTMLButtonElement).disabled = first === 1;
      (row.lastElementChild as HTMLButtonElement).disabled = first + ROW > MOST_LEVELS;
    }

    drawClock = () => {
      if (!rush) return;
      const left = Math.max(0, Math.ceil(((ends === null ? (finished ? 0 : RUSH_MS) : ends - win.performance.now())) / 1000));
      const text = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`, [, value] = figures[0]!;
      if (value.textContent !== ltr(text)) value.textContent = ltr(text);
      value.classList.toggle('is-short', ends !== null && left <= 10);
    };
    draw = () => {
      const known = readSolo(win), done = cleared(), moved = trail.length > 1;
      drawClock();
      const pieces = String(countPieces(board()));
      const values = rush ? [null, String(solved), String(known.rush)] : mode === 'levels' ? [String(level), pieces, String(known.done.size)] : [String(daysRunning(known, localDay())), pieces, String(known.days.size)];
      values.forEach((value, i) => { if (value !== null) figures[i]![1].textContent = value; });
      const [head, words] = told();
      title.textContent = head;
      if (said.textContent !== words) said.textContent = words;
      badge.hidden = !done || (rush && ends === null);
      boardEl.classList.toggle('is-waiting', rush && ends === null);
      const focused = doc.activeElement, live = playing();
      start.hidden = !rush || ends !== null;
      start.textContent = finished ? t('Again', 'مرة أخرى') : t('Start', 'ابدأ');
      saved.hidden = !hopeless;
      next.hidden = mode !== 'levels' || !done || level === MOST_LEVELS;
      onward.hidden = mode !== 'today' || !done;
      undo.hidden = again.hidden = rush && ends === null;
      undo.disabled = again.disabled = !moved || (rush && done);
      hinted.hidden = rush || done;
      hinted.disabled = !live || hint !== null || hopeless;
      pass.hidden = !rush || ends === null;
      pass.disabled = !live;
      sent.hidden = rush;
      drawLadder();
      paint();
      // A button that went away or stopped working hands the keyboard on instead of dropping it.
      if (focused === start && start.hidden) boardEl.querySelector<HTMLElement>('[tabindex="0"]')?.focus({ preventScroll: true });
      else if (done && !next.hidden && boardEl.contains(doc.activeElement)) next.focus({ preventScroll: true });
      else if ((focused === hinted || focused === undo || focused === again) && (focused as HTMLButtonElement).disabled) (hopeless ? saved : boardEl.querySelector<HTMLElement>('[tabindex="0"]'))?.focus({ preventScroll: true });
    };
    tearDown = () => mounted.dispose();
    draw();
  }

  if (mode === 'levels') {
    const asked = Number(new URLSearchParams(win.location.search).get('level'));
    level = Number.isInteger(asked) && asked >= 1 && asked <= MOST_LEVELS ? asked : openLevel(readSolo(win));
    put(levelBoard(level));
  } else put(mode === 'today' ? dayBoard(day) : rushBoard(0, 6));
  build();
  /** A page left open over midnight gets the new board, unless this one has been begun. */
  const wake = (): void => {
    if (doc.hidden || mode !== 'today' || lent || day === localDay() || (trail.length > 1 && !cleared())) return;
    day = localDay();
    put(dayBoard(day));
    draw();
  };
  doc.addEventListener('visibilitychange', wake);
  const offLocale = i18n.onLocaleChange(() => { tearDown(); copied = ''; build(); });

  return {
    dispose(): void {
      win.clearTimeout(timer);
      win.clearInterval(clock);
      ends = null;
      doc.removeEventListener('visibilitychange', wake);
      offLocale();
      sounds.close();
      tearDown();
      page.replaceChildren();
    },
  };
}
