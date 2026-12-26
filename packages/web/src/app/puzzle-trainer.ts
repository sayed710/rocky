import type { GambitClient } from '../api/client.js';
import type { PuzzleDifficulty, PuzzlePlayer, PuzzleTask } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { ApiError } from '../net/errors.js';
import { gradeMark } from '../ui/grade-mark.js';
import { el } from './dom.js';
import { rememberPuzzle } from './puzzle-bank.js';
import { isTheme, motifs } from './puzzle-library.js';
import { puzzleNote } from './puzzle-notes.js';
import { mountSolverBoard, PuzzleSolver, sideToMove } from './puzzle-solver.js';
import { solutionChips, solverWords, themeOptions } from './puzzle-words.js';
import { analysisPath } from './router.js';
import { didExercise } from './training-day.js';

export interface PuzzleTrainerOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  /** Settles once the saved sign-in has been tried. */
  readonly restored: Promise<unknown>;
  readonly session: () => { readonly userId: string } | null;
}

type State = 'signed-out' | 'loading' | 'failed' | 'open';

const SHOWN = 10;
const CHOICE_KEY = 'morphy.puzzles';
const DIFFICULTIES: readonly PuzzleDifficulty[] = ['easier', 'normal', 'harder'];

const signed = (change: number): string => (change > 0 ? `+${change}` : change < 0 ? `−${-change}` : '0');

/** Puzzles near the player's own level, one after another, each first answer rated by the server. */
export function mountPuzzleTrainer({ doc, root: page, client, i18n, restored, session }: PuzzleTrainerOptions) {
  const win = doc.defaultView!;
  let state: State = 'loading';
  let task: PuzzleTask | null = null;
  let player: PuzzlePlayer | null = null;
  let change: number | null = null;
  /** The latest request. The next one waits for it, so that the server sees them in order. */
  let busy: Promise<void> = Promise.resolve();
  let saved: 'yes' | 'no' | 'trying' = 'yes';
  /** Counts what was asked for, so that only the reply to the latest is shown. */
  let asks = 0;
  let unrated = false;
  let owner: string | null = null;
  let started = false;
  let disposed = false;
  let draw = (): void => {};
  let tearDown = (): void => {};
  let [theme, difficulty] = remembered();
  const solver = new PuzzleSolver(win, {
    settled: (solved) => {
      didExercise(win, 'puzzles', task!.puzzle.id);
      rememberPuzzle(win, owner ?? undefined, task!.puzzle.id, solved);
      save(solved);
    },
    changed: () => draw(),
  });

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;

  function remembered(): [string, PuzzleDifficulty] {
    try {
      const [kept = '', level] = (win.localStorage.getItem(CHOICE_KEY) ?? '').split(',');
      return [isTheme(kept) ? kept : '', DIFFICULTIES.find((name) => name === level) ?? 'normal'];
    } catch {
      return ['', 'normal'];
    }
  }

  async function load(): Promise<void> {
    const mine = ++asks;
    solver.load(null);
    const user = session()?.userId ?? null;
    const changed = user !== owner;
    owner = user;
    started = true;
    task = change = null;
    unrated = false;
    saved = 'yes';
    state = user ? 'loading' : 'signed-out';
    if (changed) {
      // Nothing of the player before stays, neither the figures nor the position on the board.
      player = null;
      tearDown();
      build();
    } else draw();
    if (!user) return;
    const stale = (): boolean => disposed || mine !== asks;
    try {
      const reply = busy.then(() => (stale() ? null : client.puzzles.next(theme, difficulty)));
      busy = reply.then(() => {}, () => {});
      const got = await reply;
      if (stale() || !got) return;
      task = got;
      player = got.player;
      solver.load(got.puzzle);
      state = 'open';
    } catch {
      if (stale()) return;
      state = 'failed';
    }
    draw();
  }

  /** On to another puzzle. The server gives none while it waits for the answer to this one. */
  async function advance(): Promise<void> {
    const mine = ++asks;
    await busy;
    if (saved === 'no' && mine === asks) { save(solver.answered!); await busy; }
    if (!disposed && mine === asks && saved === 'yes') void load();
  }

  function save(solved: boolean): void {
    const answering = task!, { id } = answering.puzzle;
    if (saved === 'no') { saved = 'trying'; draw(); }
    busy = client.puzzles.answer(id, solved).catch(async (error: unknown) => {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
      // Answered already, in another tab or in a request whose reply was lost: that answer stands.
      const now = await client.puzzles.player();
      return { player: now, change: now.recent.find((attempt) => attempt.id === id)?.change ?? null };
    }).then((outcome) => {
      if (disposed || task !== answering) return;
      saved = 'yes';
      ({ player, change } = outcome);
      unrated = change === null;
      draw();
    }, () => {
      if (disposed || task !== answering) return;
      saved = 'no';
      draw();
    });
  }

  function choose(nextTheme: string, nextDifficulty: PuzzleDifficulty): void {
    [theme, difficulty] = [nextTheme, nextDifficulty];
    try { win.localStorage.setItem(CHOICE_KEY, `${theme},${difficulty}`); } catch { /* The choice holds for this visit. */ }
    void advance();
  }

  function build(): void {
    const button = (text: string, run: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls }, text);
      made.addEventListener('click', run);
      return made;
    };
    const boardEl = el(doc, 'section', { id: 'puzzle-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });

    const count = (name: string): readonly [HTMLElement, HTMLElement] => {
      const value = el(doc, 'dd');
      return [el(doc, 'div', {}, el(doc, 'dt', {}, name), value), value];
    };
    const [ratingBox, rating] = count(t('Your rating', 'تقييمك'));
    const [streakBox, streak] = count(t('In a row', 'متتالية'));
    const [solvedBox, solved] = count(t('Solved', 'حللتها'));
    const counts = el(doc, 'dl', { class: 'learn-counts' }, ratingBox, streakBox, solvedBox);
    const recent = el(doc, 'ol', { class: 'puzzle-recent', 'aria-label': t('Your latest puzzles', 'آخر ألغازك') });

    const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' });
    const title = el(doc, 'strong');
    const moved = el(doc, 'span', { class: 'puzzle-change' });
    const said = el(doc, 'p', { role: 'status' });
    const bubble = el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, badge, title, moved), said);

    const help = button(t('Hint', 'تلميح'), () => solver.hint());
    const show = button(t('Show the solution', 'اعرض الحل'), () => solver.reveal());
    const forward = button(t('Next puzzle', 'اللغز التالي'), () => void advance(), 'button primary');
    const again = button(t('Save the result', 'احفظ النتيجة'), () => { if (saved === 'no') save(solver.answered!); });
    const retry = button(t('Try again', 'حاول مرة أخرى'), () => void load(), 'button primary');
    const signIn = el(doc, 'a', { class: 'button primary', href: '#auth' }, t('Sign in', 'سجّل الدخول'));
    const analyse = el(doc, 'a', { class: 'button' }, t('Analyse', 'حلّلها'));
    const actions = el(doc, 'div', { class: 'rg-actions' }, help, show, forward, analyse, again, retry, signIn);

    const line = el(doc, 'div', { class: 'rg-line', dir: 'ltr', role: 'group', 'aria-label': t('The solution', 'الحل') });
    const idea = el(doc, 'p');
    const solution = el(doc, 'div', { class: 'rg-lab learn-solution' }, line, idea);

    const select = (name: string, options: readonly HTMLElement[], value: string): readonly [HTMLElement, HTMLSelectElement] => {
      const made = el(doc, 'select', { class: 'input' }, ...options);
      made.value = value;
      return [el(doc, 'label', {}, name, made), made];
    };
    const [themeBox, themes] = select(t('Theme', 'الموضوع'),
      themeOptions(doc, ar()), theme);
    const [levelBox, level] = select(t('Difficulty', 'الصعوبة'),
      ([['easier', t('Easier than my level', 'أسهل من مستواي')], ['normal', t('At my level', 'على مستواي')], ['harder', t('Harder than my level', 'أصعب من مستواي')]] as const)
        .map(([key, text]) => el(doc, 'option', { value: key }, text)), difficulty);
    const choices = el(doc, 'div', { class: 'puzzle-choices' }, themeBox, levelBox);
    choices.addEventListener('change', () => choose(themes.value, level.value as PuzzleDifficulty));
    const link = (href: string, route: string, text: string): HTMLElement => el(doc, 'a', { href, 'data-route': route }, text);
    const more = el(doc, 'nav', { class: 'puzzle-more', 'aria-label': t('More puzzles', 'ألغاز أخرى') }, link('/puzzles/themes', 'puzzle-themes', t('My strengths and all themes', 'نقاط قوتي وكل المواضيع')),
      link('/puzzles/streak', 'puzzle-run', t('Puzzle streak', 'سلسلة الألغاز')), link('/puzzles/library', 'puzzle-library', t('Practise without a rating', 'تدرّب دون تقييم')));

    const side = el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Puzzle', 'اللغز') },
      el(doc, 'h1', { id: 'puzzle-trainer-title' }, t('Puzzles at your level', 'ألغاز على مستواك')), counts, recent, bubble, actions, solution, choices, more);
    page.replaceChildren(boardEl, feedback, side);

    const board = mountSolverBoard({ boardEl, feedbackEl: feedback, i18n, solver });

    function words(): string {
      const kept = saved === 'yes' ? '' : saved === 'trying' ? t(' Saving the result…', ' جارٍ حفظ النتيجة…')
        : t(' The result was not saved, so your rating did not change.', ' لم تُحفظ النتيجة، فلم يتغير تقييمك.');
      return told() + kept + (unrated ? t(' Another puzzle was opened in another tab, so this one was not rated.', ' فُتح لغز آخر في علامة تبويب أخرى، فلم يُحتسب هذا اللغز.') : '');
    }

    function told(): string {
      switch (state) {
        case 'signed-out': return t('Sign in, or play as a guest, and get puzzles that follow your level.', 'سجّل الدخول أو العب كضيف، وستأتيك ألغاز تتبع مستواك.');
        case 'loading': return t('Loading…', 'جارٍ التحميل…');
        case 'failed': return t('The puzzle did not load.', 'تعذّر تحميل اللغز.');
        case 'open': {
          if (solver.phase !== 'done') return solverWords(solver, ar());
          const names = motifs.filter(([key]) => task!.puzzle.themes.includes(key)).map(([, arabic, en]) => t(en, arabic)).join(t(', ', '، '));
          return t(`This puzzle is rated ${task!.puzzle.rating}.`, `تقييم هذا اللغز ${task!.puzzle.rating}.`) + (names && ` ${names}.`);
        }
      }
    }

    function drawSolution(): void {
      solution.hidden = state !== 'open' || solver.phase !== 'done';
      if (solution.hidden) return;
      solutionChips(doc, line, solver);
      idea.textContent = puzzleNote(task!.puzzle.themes.join(' '), ar(), theme || undefined);
      idea.hidden = !idea.textContent;
    }

    function drawPlayer(): void {
      counts.hidden = recent.hidden = !player;
      if (!player) return;
      rating.textContent = ltr(`${player.rating}${player.provisional ? '?' : ''}`);
      rating.title = player.provisional ? t('Still finding your level', 'ما زلنا نحدد مستواك') : '';
      streak.textContent = String(player.streak);
      solved.textContent = ltr(`${player.solved}/${player.played}`);
      recent.replaceChildren(...player.recent.slice(0, SHOWN).reverse().map((attempt) =>
        el(doc, 'li', { class: attempt.solved ? 'is-solved' : 'is-missed', 'aria-label': `${attempt.solved ? t('Solved', 'محلول') : t('Missed', 'لم يُحل')} ${signed(attempt.change)}` }, ltr(signed(attempt.change)))));
    }

    let spoken = '';
    draw = () => {
      const open = state === 'open', asking = open && solver.phase === 'asking', done = open && solver.phase === 'done', { answered } = solver;
      drawPlayer();
      badge.hidden = !open || (!done && answered === null);
      if (!badge.hidden) badge.replaceChildren(gradeMark(doc, answered === false ? 'blunder' : 'best'));
      title.textContent = done ? (answered ? t('Solved', 'أحسنت') : t('Missed this time', 'فاتتك هذه المرة'))
        : open ? t('Your move', 'دورك') : state === 'signed-out' ? t('Puzzles that follow you', 'ألغاز تتبع مستواك') : '';
      moved.textContent = change === null ? '' : ltr(signed(change));
      moved.classList.toggle('is-missed', answered === false);
      const text = words();
      if (text !== spoken) said.replaceChildren(el(doc, 'span', {}, text));
      spoken = text;
      const focused = doc.activeElement;
      help.hidden = show.hidden = !open || done;
      help.disabled = !asking || solver.hinted;
      show.disabled = !asking;
      forward.hidden = analyse.hidden = !done;
      if (task) analyse.href = analysisPath({ fen: task.puzzle.fen, flipped: sideToMove(task.puzzle.fen) === 'black' });
      retry.hidden = state !== 'failed';
      again.hidden = saved === 'yes' || !(asking || done);
      signIn.hidden = state !== 'signed-out';
      choices.hidden = state === 'signed-out';
      board.paint(open);
      drawSolution();
      // The pressed button is switched off while the solution plays, which drops its focus.
      if (done && (focused === show || focused === doc.body || boardEl.contains(focused))) forward.focus({ preventScroll: true });
      else if (focused === again && again.hidden) (forward.hidden ? show : forward).focus({ preventScroll: true });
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
      offLocale();
      tearDown();
      solver.dispose();
      page.replaceChildren();
    },
  };
}
