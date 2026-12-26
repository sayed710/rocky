import { Position } from '@chess-platform/core';
import type { GambitClient } from '../api/client.js';
import type { MistakeCard, MistakeSchedule, MistakeSet } from '../api/models.js';
import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import { dateLocale } from '../i18n/metadata.js';
import { ApiError } from '../net/errors.js';
import { GRADE_COLORS, gradeMark } from '../ui/grade-mark.js';
import { classifyFailure } from './analysis-controller.js';
import { mountBoard } from './board.js';
import { el } from './dom.js';
import { gameReviewAnnotation, gradeLabel } from './game-review-annotation.js';
import { expectedPoints } from './move-grade.js';
import { moveAudio } from './move-sounds.js';
import { lineMotif, lineSteps, motifSentence, type LineStep } from './review-tactics.js';
import { legalTargets } from './review-walk.js';
import { analysisPath } from './router.js';
import { didExercise } from './training-day.js';

export interface MistakesPageOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  /** Settles once the saved sign-in has been tried. */
  readonly restored: Promise<unknown>;
  readonly session: () => { readonly userId: string } | null;
}

/** A move that keeps all but this much of the winning chances also solves the position, as on the server. */
const AS_GOOD = 0.05;
const CHECK_MS = 400;
const UNITS = [['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000]] as const;

const NOTHING: MistakeSet = { cards: [], due: 0, learning: 0, memorised: 0, nextAt: null };

type State = 'signed-out' | 'loading' | 'failed' | 'asking' | 'checking' | 'solved' | 'empty' | 'rest';

/** "in 10 minutes", "in 3 days". */
export function inTime(at: string, locale: string, now = Date.now()): string {
  const left = Math.max(60_000, Date.parse(at) - now);
  const [unit, size] = UNITS.find(([, ms]) => left >= ms * 0.95)!;
  return new Intl.RelativeTimeFormat(dateLocale(locale)).format(Math.round(left / size), unit);
}

/** Practice on the positions where a review found the player going wrong, each asked again at growing intervals. */
export function mountMistakesPage({ doc, root: page, client, i18n, restored, session }: MistakesPageOptions) {
  const sounds = moveAudio(doc.defaultView!);
  let state: State = 'loading';
  let set = NOTHING;
  let card: MistakeCard | null = null;
  let steps: readonly LineStep[] = [];
  /** The move that solved it, which need not be the engine's. */
  let found: LineStep | null = null;
  let at = 0;
  let hints = 0;
  /** The first try, or the first help, settles how the card went. */
  let answered = false;
  let saving: Promise<void> = Promise.resolve();
  let next: MistakeSchedule | null = null;
  let message = '';
  let owner: string | null = null;
  let started = false;
  let disposed = false;
  let draw = (): void => {};
  let tearDown = (): void => {};

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const san = (text: string): string => `\u2066${text}\u2069`;
  const white = (fen: string): boolean => fen.split(' ')[1] === 'w';

  async function load(): Promise<void> {
    const user = session()?.userId ?? null;
    const changed = user !== owner;
    owner = user;
    started = true;
    card = null;
    message = '';
    state = user ? 'loading' : 'signed-out';
    if (changed) {
      // Nothing of the player before stays, neither the totals nor the position on the board.
      set = NOTHING;
      tearDown();
      build();
    } else draw();
    if (!user) return;
    try {
      const got = await client.mistakes.due();
      if (disposed || owner !== user) return;
      set = got;
      ask(0);
    } catch (error) {
      if (disposed || owner !== user) return;
      if (classifyFailure(error) === 'active-game') {
        message = t('They hold the engine’s answers, so they wait until your live game is over.', 'فيها إجابات المحرك، لذا تنتظر حتى تنتهي مباراتك الجارية.');
      }
      state = 'failed';
      draw();
    }
  }

  function ask(index: number): void {
    card = set.cards[index] ?? null;
    if (!card) {
      state = set.learning + set.memorised ? 'rest' : 'empty';
      draw();
      return;
    }
    steps = lineSteps(card.fen, card.line);
    found = next = null;
    at = hints = 0;
    answered = false;
    message = '';
    state = 'asking';
    draw();
  }

  /** Ask for more once this batch is through: a card missed at the start may be due again. */
  async function onward(): Promise<void> {
    const index = card ? set.cards.indexOf(card) + 1 : 0;
    if (index < set.cards.length) { ask(index); return; }
    await saving;
    if (!disposed) await load();
  }

  function settle(right: boolean): void {
    if (answered || !card) return;
    answered = true;
    const { id } = card, user = owner;
    didExercise(doc.defaultView!, 'mistakes', id);
    set = { ...set, due: Math.max(0, set.due - 1) };
    saving = client.mistakes.answer(id, right).then((schedule) => {
      if (disposed || owner !== user) return;
      if (schedule.dueAt === null) set = { ...set, learning: set.learning - 1, memorised: set.memorised + 1 };
      if (card?.id !== id) return;
      next = schedule;
      draw();
    }, (error: unknown) => {
      // Answered in another tab already: that answer stands.
      if (disposed || card?.id !== id || (error instanceof ApiError && error.status === 409)) return;
      message = t('This answer was not saved. It will be asked again.', 'لم تُحفظ هذه الإجابة، وسيعود السؤال مرة أخرى.');
      draw();
    });
  }

  function solve(step: LineStep): void {
    found = step;
    at = 0;
    state = 'solved';
    draw();
    void sounds.play(step.san, 'best');
  }

  /** Whether a move the review did not list keeps the position too. Throws when the engine does not say. */
  async function alsoGood(fen: string, step: LineStep): Promise<boolean> {
    const status = Position.fromFen(step.fen).status();
    if (status.over && status.reason === 'checkmate') return true;
    const value = async (asked: string): Promise<number> => {
      const [line] = (await client.analysis.analyse({ fen: asked, variant: 'standard', multiPv: 1, movetimeMs: CHECK_MS })).lines;
      if (!line) throw new Error('The engine had no answer');
      return expectedPoints(line.evaluation);
    };
    // A move that ends the game any other way draws it.
    return await value(fen) - (status.over ? 0.5 : 1 - await value(step.fen)) <= AS_GOOD;
  }

  async function play(uci: string): Promise<void> {
    const asked = card;
    if (!asked || state !== 'asking') return;
    const step = lineSteps(asked.fen, [uci], 1)[0];
    if (!step) return;
    let right = asked.accepted.includes(uci);
    if (!right && uci !== asked.played) {
      state = 'checking';
      found = step;
      draw();
      let unknown: unknown = null;
      try { right = await alsoGood(asked.fen, step); } catch (error) { unknown = error; }
      if (disposed || card !== asked || state !== 'checking') return;
      if (unknown) {
        // Nobody knows whether it is wrong, so it does not count.
        found = null;
        state = 'asking';
        message = classifyFailure(unknown) === 'active-game'
          ? t(`${san(step.san)} cannot be checked while you have a live game. Look for another move, or come back after it.`, `لا يمكن فحص ${san(step.san)} ما دامت لديك مباراة جارية. ابحث عن نقلة أخرى أو عُد بعدها.`)
          : t(`${san(step.san)} could not be checked just now. Play it again, or try another move.`, `تعذّر فحص ${san(step.san)} الآن. العبها مرة أخرى أو جرّب غيرها.`);
        draw();
        return;
      }
    }
    if (right) {
      settle(true);
      solve(step);
      return;
    }
    settle(false);
    found = null;
    state = 'asking';
    message = uci === asked.played
      ? t(`${san(step.san)} is what you played in the game. Look for something better.`, `${san(step.san)} هي نقلتك في المباراة. ابحث عن أفضل منها.`)
      : t(`${san(step.san)} is not the move here. Try again.`, `${san(step.san)} ليست النقلة المطلوبة هنا. حاول مرة أخرى.`);
    draw();
  }

  function hint(): void {
    settle(false);
    hints = 1;
    message = '';
    draw();
  }
  function reveal(): void {
    settle(false);
    if (steps[0]) solve(steps[0]);
  }

  async function forget(): Promise<void> {
    if (!card) return;
    const gone = card, index = set.cards.indexOf(gone), user = owner;
    try {
      await saving;
      await client.mistakes.remove(gone.id);
    } catch {
      if (disposed || card !== gone) return;
      message = t('It was not removed. Try again.', 'لم يُحذف. حاول مرة أخرى.');
      draw();
      return;
    }
    if (disposed || owner !== user) return;
    set = {
      ...set, cards: set.cards.filter((kept) => kept !== gone), due: Math.max(0, set.due - (answered ? 0 : 1)),
      ...(next?.dueAt === null ? { memorised: set.memorised - 1 } : { learning: set.learning - 1 }),
    };
    if (card !== gone) return;
    if (index < set.cards.length) ask(index);
    else await load();
  }

  function build(): void {
    const button = (text: string, run: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls }, text);
      made.addEventListener('click', run);
      return made;
    };
    const link = (text: string, href: string, route: string, cls = 'button'): HTMLAnchorElement => el(doc, 'a', { class: cls, href, 'data-route': route }, text);
    const boardEl = el(doc, 'section', { id: 'learn-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });

    const count = (name: string): readonly [HTMLElement, HTMLElement] => {
      const value = el(doc, 'dd');
      return [el(doc, 'div', {}, el(doc, 'dt', {}, name), value), value];
    };
    const [dueBox, due] = count(t('Due now', 'مستحق الآن'));
    const [learningBox, learning] = count(t('Learning', 'قيد التعلّم'));
    const [memorisedBox, memorised] = count(t('Memorised', 'حفظتها'));
    const counts = el(doc, 'dl', { class: 'learn-counts' }, dueBox, learningBox, memorisedBox);

    const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' });
    const title = el(doc, 'strong');
    const said = el(doc, 'p', { role: 'status' });
    const bubble = el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, badge, title), said);

    const help = button(t('Hint', 'تلميح'), hint);
    const show = button(t('Show the move', 'اعرض النقلة'), reveal);
    const forward = button(t('Next', 'التالي'), () => void onward(), 'button primary');
    const retry = button(t('Try again', 'حاول مرة أخرى'), () => void load(), 'button primary');
    const signIn = el(doc, 'a', { class: 'button primary', href: '#auth' }, t('Sign in', 'سجّل الدخول'));
    const games = link(t('Review one of your games', 'راجع إحدى مبارياتك'), '/profile', 'profile', 'button primary');
    const bring = link(t('Import a game', 'استورد مباراة'), '/analysis', 'analysis');
    const actions = el(doc, 'div', { class: 'rg-actions' }, help, show, forward, retry, signIn, games, bring);

    const line = el(doc, 'div', { class: 'rg-line', dir: 'ltr', role: 'group', 'aria-label': t('How it goes on', 'كيف تستمر') });
    const idea = el(doc, 'p');
    const solution = el(doc, 'div', { class: 'rg-lab learn-solution' }, line, idea);
    const game = el(doc, 'a', { class: 'button' }, t('See it in the game', 'شاهدها في المباراة'));
    const drop = button(t('Stop asking this', 'لا تسألني عنها'), () => void forget());
    const extra = el(doc, 'div', { class: 'lab-actions' }, game, drop);
    const side = el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Practice', 'التدريب') },
      el(doc, 'h1', { id: 'mistakes-page-title' }, t('Learn from your mistakes', 'تعلّم من أخطائك')), counts, bubble, actions, solution, extra);
    page.replaceChildren(boardEl, feedback, side);

    let targets = new Map<string, string[]>();
    const board = mountBoard({ boardEl, feedbackEl: feedback }, {
      i18n, playerColor: null, onMove: (uci) => void play(uci),
      oracle: { setPosition: () => {}, destinations: (from) => (targets.get(from) ?? []) as Square[] },
    });

    let drawn = '';
    function paint(): void {
      const shown = found && (state !== 'solved' || at === 0) ? found : steps[at];
      const key = [card?.id, state, at, hints, message].join();
      if (drawn === key) return;
      drawn = key;
      board.setInputEnabled(state === 'asking');
      if (!card) { board.setPlayerColor(null); return; }
      const side = white(card.fen) ? 'white' : 'black';
      board.setOrientation(side);
      board.setPlayerColor(side);
      board.setLastMove(null, null);
      board.view.setReviewSuggestion(null);
      if (found && shown) {
        board.setPosition(shown.fen);
        const solved = state === 'solved' && at === 0;
        board.view.showVerdict(shown.uci, solved ? 'best' : '', solved ? GRADE_COLORS['best']! : 'var(--last)', shown.san.startsWith('O-O'));
        return;
      }
      targets = legalTargets(card.fen);
      board.setPosition(card.fen);
      // The square of the piece to move, or what was played in the game.
      const from = steps[0]?.uci.slice(0, 2) ?? '';
      if (hints) board.view.showVerdict(from + from, '', GRADE_COLORS['best']!, false, false);
      else board.view.showVerdict(card.played, '', GRADE_COLORS[card.grade] ?? 'var(--last)', false, false);
    }

    function words(): string {
      const more = message && ` ${message}`;
      switch (state) {
        case 'signed-out': return t('Sign in, and every game you review leaves its mistakes here to practise.', 'سجّل الدخول، وكل مباراة تراجعها ستترك أخطاءها هنا لتتدرّب عليها.');
        case 'loading': return t('Loading…', 'جارٍ التحميل…');
        case 'failed': return message || t('Your mistakes did not load.', 'تعذّر تحميل أخطائك.');
        case 'empty': return t('Review a game and its mistakes wait here. Each one comes back after a day, three days, a week and three weeks, until you know it.',
          'راجع مباراة وستجد أخطاءها هنا. يعود كل خطأ بعد يوم، ثم 3 أيام، ثم أسبوع، ثم 3 أسابيع، حتى تحفظه.');
        case 'rest': return set.nextAt ? t(`Nothing left for now. The next one comes back ${inTime(set.nextAt, 'en')}.`, `لا شيء الآن. يعود الخطأ التالي ${inTime(set.nextAt, 'ar')}.`)
          : t('You know them all. Review another game to find new ones.', 'حفظتها كلها. راجع مباراة أخرى لتجد غيرها.');
        case 'checking': return t('Checking your move…', 'جارٍ فحص نقلتك…');
        case 'solved': {
          const name = san(found!.san);
          const back = !next ? '' : next.dueAt ? t(` It comes back ${inTime(next.dueAt, 'en')}.`, ` ستعود إليك ${inTime(next.dueAt, 'ar')}.`)
            : t(' You know this one now.', ' حفظت هذه.');
          const first = steps[0] && found!.uci !== steps[0].uci ? san(steps[0].san) : '';
          return (first ? t(`${name} works too. The engine’s first choice is ${first}.`, `${name} صحيحة أيضًا. اختيار المحرك الأول هو ${first}.`)
            : t(`${name} is the move.`, `النقلة هي ${name}.`)) + back + more;
        }
        case 'asking': {
          const piece = steps[0]?.uci.slice(0, 2) ?? '';
          return hints && !message ? t(`Move the piece on ${san(piece)}.`, `حرّك القطعة الموجودة على ${san(piece)}.`)
            : message || (white(card!.fen) ? t('Find a better move for White.', 'ابحث عن نقلة أفضل للأبيض.') : t('Find a better move for Black.', 'ابحث عن نقلة أفضل للأسود.'));
        }
      }
    }

    function drawSolution(): void {
      // The line belongs to the best move; another good one has none to show.
      const known = state === 'solved' && found?.uci === steps[0]?.uci;
      solution.hidden = !known;
      if (!known) return;
      line.replaceChildren(...steps.map((step, i) => {
        const made = button(step.san, () => { at = i; draw(); line.querySelectorAll('button')[i]?.focus({ preventScroll: true }); }, '');
        if (i === at) made.setAttribute('aria-current', 'step');
        return made;
      }));
      const motif = lineMotif(card!.fen, steps.map((step) => step.uci));
      idea.textContent = (motif && motifSentence(motif, ar())) ?? '';
      idea.hidden = !idea.textContent;
    }

    let spoken = '';
    draw = () => {
      const open = card !== null, asking = state === 'asking' || state === 'checking';
      counts.hidden = state === 'signed-out' || state === 'failed' || state === 'empty';
      due.textContent = String(set.due);
      learning.textContent = String(set.learning);
      memorised.textContent = String(set.memorised);
      badge.hidden = !open;
      const played = open ? lineSteps(card!.fen, [card!.played], 1)[0] : undefined;
      if (open) badge.replaceChildren(gradeMark(doc, state === 'solved' ? 'best' : card!.grade));
      const [, turn, , , , full] = card?.fen.split(' ') ?? [];
      const numbered = `${full}${turn === 'w' ? '.' : '...'}${played?.san ?? card?.played ?? ''}`;
      const grade = open ? gradeLabel(i18n, gameReviewAnnotation(card!.grade).label) : '';
      title.textContent = !open ? { 'signed-out': t('Your own puzzles', 'ألغاز من مبارياتك'), empty: t('No mistakes yet', 'لا أخطاء بعد'), rest: t('Done for now', 'انتهيت الآن') }[state as string] ?? ''
        : t(`You played ${san(numbered)} · ${grade}`, `لعبت ${san(numbered)} · ${grade}`);
      const text = words();
      if (text !== spoken) said.replaceChildren(el(doc, 'span', {}, text));
      spoken = text;
      const focused = doc.activeElement;
      help.hidden = show.hidden = !asking;
      help.disabled = hints > 0 || state === 'checking';
      show.disabled = state === 'checking';
      forward.hidden = state !== 'solved';
      retry.hidden = state !== 'failed';
      signIn.hidden = state !== 'signed-out';
      games.hidden = bring.hidden = state !== 'empty' && state !== 'rest';
      extra.hidden = !open;
      game.hidden = !card?.gameId;
      if (card?.gameId) game.href = analysisPath({ game: card.gameId, ply: card.ply, flipped: !white(card.fen) });
      paint();
      drawSolution();
      if (state === 'solved' && (focused === show || boardEl.contains(focused))) forward.focus({ preventScroll: true });
      else if (focused === help && help.disabled && asking) show.focus({ preventScroll: true });
    };
    tearDown = () => board.dispose();
    draw();
  }

  build();
  const offLocale = i18n.onLocaleChange(() => { tearDown(); build(); });
  const sessionChanged = (): void => { if (!disposed && (session()?.userId ?? null) !== owner) void load(); };
  // The session may have been reported while it was being restored.
  const start = (): void => { if (!disposed && !started) void load(); };
  void restored.then(start, start);

  return {
    onSessionChange: sessionChanged,
    dispose(): void {
      disposed = true;
      sounds.close();
      offLocale();
      tearDown();
      page.replaceChildren();
    },
  };
}
