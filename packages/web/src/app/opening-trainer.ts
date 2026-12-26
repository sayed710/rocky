import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import { GRADE_COLORS, gradeMark } from '../ui/grade-mark.js';
import { mountBoard } from './board.js';
import { el } from './dom.js';
import { moveAudio } from './move-sounds.js';
import { OPENING_GROUPS, OPENINGS, type Opening } from './opening-catalog.js';
import { lineKey, openingSteps, otherLine, START } from './opening-play.js';
import { rememberSolved, solvedIn } from './practice-progress.js';
import { lineSteps } from './review-tactics.js';
import { legalTargets } from './review-walk.js';
import { analysisPath } from './router.js';

export interface OpeningTrainerOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly i18n: I18nManager;
  readonly opening: Opening;
}

/** `shown` ends the first time through a line, in which every move is given; `done` ends it from memory. */
type State = 'waiting' | 'asking' | 'shown' | 'done';

/** The other side answers after this long. */
const REPLY_MS = 450;

/** One opening, line by line: first with every move shown, then from memory. */
export function mountOpeningTrainer({ doc, root: page, i18n, opening }: OpeningTrainerOptions) {
  const win = doc.defaultView!;
  const sounds = moveAudio(win);
  const { side, lines } = opening;
  const learned = (at: number): boolean => solvedIn(win, 'openings').has(lineKey(opening, lines[at]!));
  let state: State = 'waiting';
  let at = 0;
  let steps = openingSteps(lines[0]!.moves);
  let fromMemory = false;
  /** How many moves were played, and after how many the board stands; fewer only once the line is over. */
  let ply = 0;
  let seen = 0;
  let hinted = false;
  let clean = true;
  let wrongs = 0;
  /** Put together when shown, so that it follows the language of the page. */
  let message = (): string => '';
  let timer = 0;
  let draw = (): void => {};
  let tearDown = (): void => {};

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;
  const word = (words: readonly [string, string]): string => words[ar() ? 1 : 0];
  const position = (): string => steps[seen - 1]?.fen ?? START;

  function start(line: number, memory: boolean): void {
    at = line;
    steps = openingSteps(lines[line]!.moves);
    fromMemory = memory;
    ply = seen = 0;
    clean = true;
    message = () => '';
    go();
  }

  /** Whoever is to move: the player is asked, the other side answers by itself. */
  function go(): void {
    win.clearTimeout(timer);
    hinted = false;
    if (ply === steps.length) {
      state = fromMemory ? 'done' : 'shown';
      if (fromMemory) rememberSolved(win, 'openings', lineKey(opening, lines[at]!), clean ? 2 : 1);
    } else if ((ply % 2 === 0) === (side === 'w')) {
      state = 'asking';
    } else {
      state = 'waiting';
      timer = win.setTimeout(advance, REPLY_MS);
    }
    draw();
  }
  function advance(): void {
    void sounds.play(steps[ply]!.san);
    seen = ++ply;
    go();
  }

  function play(uci: string): void {
    if (state !== 'asking') return;
    const wanted = steps[ply]!.san, san = lineSteps(position(), [uci], 1)[0]!.san;
    if (san === wanted) {
      message = () => (fromMemory ? t(`${ltr(san)} is right.`, `${ltr(san)} صحيحة.`) : '');
      advance();
      return;
    }
    wrongs++;
    const other = otherLine(opening, lines[at]!, ply, san);
    if (!other) clean = false;
    message = () => (other
      ? t(`${ltr(san)} is good too: it is the line “${word(other.name)}”. Here another move is asked for.`, `${ltr(san)} جيدة أيضًا: إنها خط «${word(other.name)}». المطلوب هنا نقلة أخرى.`)
      : t(`${ltr(san)} is not the move of this line. Try another.`, `${ltr(san)} ليست نقلة هذا الخط. جرّب غيرها.`));
    draw();
  }

  function hint(): void {
    if (state !== 'asking') return;
    hinted = true;
    clean = false;
    message = () => '';
    draw();
  }
  function reveal(): void {
    if (state !== 'asking') return;
    clean = false;
    message = () => '';
    advance();
  }

  function build(): void {
    const button = (text: string, run: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls }, text);
      made.addEventListener('click', run);
      return made;
    };
    const boardEl = el(doc, 'section', { id: 'opening-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });
    const place = OPENINGS.indexOf(opening), following = OPENINGS[(place + 1) % OPENINGS.length]!;
    const group = OPENING_GROUPS.find(({ openings }) => openings.includes(opening))!;

    const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' });
    badge.append(gradeMark(doc, 'best'));
    const title = el(doc, 'strong');
    const said = el(doc, 'p', { role: 'status' });
    const bubble = el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, badge, title), said);

    const help = button(t('Hint', 'تلميح'), hint);
    const show = button(t('Show the move', 'اعرض النقلة'), reveal);
    const memory = button(t('Play it from memory', 'العبه من الذاكرة'), () => start(at, true), 'button primary');
    const nextLine = button(t('Next line', 'الخط التالي'), () => start(at + 1, learned(at + 1)), 'button primary');
    const nextOpening = el(doc, 'a', { class: 'button primary', href: `/openings/${following.id}`, 'data-route': 'opening' }, t('Next opening', 'الافتتاح التالي'));
    const again = button(t('Start again', 'ابدأ من جديد'), () => start(at, fromMemory));
    const analyse = el(doc, 'a', { class: 'button' }, t('Analyse', 'حلّله'));
    const actions = el(doc, 'div', { class: 'rg-actions' }, memory, help, show, nextLine, nextOpening, again, analyse);

    const picks = lines.map(({ name }, i) => button(word(name), () => start(i, learned(i)), 'opening-line'));
    const lineList = el(doc, 'div', { class: 'opening-lines', role: 'group', 'aria-label': t('Lines', 'الخطوط') }, ...picks);
    const moves = el(doc, 'div', { class: 'rg-line', dir: 'ltr', role: 'group', 'aria-label': t('The moves', 'النقلات') });
    const idea = el(doc, 'p', { class: 'endgame-idea' });
    const aside = el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Opening', 'الافتتاح') },
      el(doc, 'p', { class: 'endgame-place' },
        el(doc, 'a', { href: '/openings', 'data-route': 'openings' }, t('All openings', 'كل الافتتاحيات')), ` · ${word(group.name)}`),
      el(doc, 'h1', { id: 'opening-title' }, word(opening.name)),
      bubble, actions, lineList, moves, idea);
    page.replaceChildren(boardEl, feedback, aside);

    const colour = side === 'w' ? 'white' : 'black';
    let targets = new Map<string, string[]>();
    const board = mountBoard({ boardEl, feedbackEl: feedback }, {
      i18n, playerColor: colour, onMove: play,
      oracle: { setPosition: () => {}, destinations: (from) => (targets.get(from) ?? []) as Square[] },
    });
    board.setOrientation(colour);

    let drawn = '';
    function paint(): void {
      const key = [state, at, seen, hinted, wrongs, fromMemory].join();
      if (drawn === key) return;
      drawn = key;
      const fen = position(), made = steps[seen - 1], wanted = steps[ply]?.uci;
      board.setInputEnabled(state === 'asking');
      targets = legalTargets(fen);
      board.setPosition(fen);
      board.setLastMove(null, null);
      board.view.setReviewSuggestion(state === 'asking' && !fromMemory ? wanted! : null);
      if (state === 'asking' && hinted) board.view.showVerdict(wanted!.slice(0, 2).repeat(2), '', GRADE_COLORS['best']!, false, false);
      else if (made) board.view.showVerdict(made.uci, '', 'var(--last)', false);
    }

    function words(): string {
      const next = steps[ply]?.san;
      switch (state) {
        case 'waiting': return side === 'w' ? t(`Black plays ${ltr(next!)}.`, `يلعب الأسود ${ltr(next!)}.`) : t(`White plays ${ltr(next!)}.`, `يلعب الأبيض ${ltr(next!)}.`);
        case 'shown': return t('That is the whole line. Now play it from memory.', 'هذا هو الخط كله. والآن العبه من الذاكرة.');
        case 'done': return clean ? t('You played it all from memory.', 'لعبته كله من الذاكرة.')
          : t('Done, with help or a wrong try. Start again to play it clean.', 'أتممته بمساعدة أو بعد محاولة خاطئة. ابدأ من جديد لتلعبه دون خطأ.');
        case 'asking': {
          if (hinted) return t(`Move the piece on ${ltr(steps[ply]!.uci.slice(0, 2))}.`, `حرّك القطعة الموجودة على ${ltr(steps[ply]!.uci.slice(0, 2))}.`);
          const ask = fromMemory ? t('Your move.', 'دورك.') : t(`Play ${ltr(next!)}.`, `العب ${ltr(next!)}.`);
          return `${message()} ${ask}`.trim();
        }
      }
    }

    let spoken = '';
    draw = () => {
      const line = lines[at]!, over = state === 'shown' || state === 'done', last = at === lines.length - 1;
      const solved = solvedIn(win, 'openings');
      badge.hidden = !over;
      title.textContent = word(line.name);
      idea.textContent = `${word(line.idea)} ${word(opening.idea)}`;
      const text = words();
      if (text !== spoken) said.replaceChildren(el(doc, 'span', {}, text));
      spoken = text;
      const focused = doc.activeElement;
      memory.hidden = fromMemory;
      memory.classList.toggle('primary', state === 'shown');
      help.hidden = show.hidden = !fromMemory || over;
      help.disabled = hinted;
      nextLine.hidden = state !== 'done' || last;
      nextOpening.hidden = state !== 'done' || !last;
      again.disabled = ply === 0;
      analyse.hidden = !over;
      analyse.href = analysisPath({ fen: steps.at(-1)!.fen, flipped: side === 'b' });
      picks.forEach((pick, i) => {
        const how = solved.get(lineKey(opening, lines[i]!));
        pick.replaceChildren(word(lines[i]!.name), ...(how ? [el(doc, 'span', { class: how === 2 ? 'is-clean' : '', role: 'img', 'aria-label': how === 2 ? t('Learned', 'تعلّمته') : t('Learned with help', 'تعلّمته بمساعدة') }, '✓')] : []));
        if (i === at) pick.setAttribute('aria-current', 'true');
        else pick.removeAttribute('aria-current');
      });
      moves.hidden = ply === 0;
      moves.replaceChildren(...steps.slice(0, ply).map(({ san }, i) => {
        const chip = button(i % 2 ? san : `${i / 2 + 1}. ${san}`, () => { seen = i + 1; draw(); moves.querySelectorAll('button')[i]?.focus({ preventScroll: true }); }, '');
        if (i === seen - 1) chip.setAttribute('aria-current', 'step');
        chip.disabled = !over;
        return chip;
      }));
      if (seen === ply) moves.scrollTop = moves.scrollHeight;
      paint();
      const lost = focused === doc.body || boardEl.contains(focused) || focused === show || focused === memory;
      if (state === 'shown' && lost) memory.focus({ preventScroll: true });
      else if (state === 'done' && lost) (last ? nextOpening : nextLine).focus({ preventScroll: true });
      else if (focused === help && help.disabled) show.focus({ preventScroll: true });
    };
    tearDown = () => board.dispose();
    draw();
  }

  build();
  const first = Math.max(0, lines.findIndex((_, i) => !learned(i)));
  start(first, learned(first));
  const offLocale = i18n.onLocaleChange(() => { tearDown(); build(); });

  return {
    dispose(): void {
      win.clearTimeout(timer);
      sounds.close();
      offLocale();
      tearDown();
      page.replaceChildren();
    },
  };
}
