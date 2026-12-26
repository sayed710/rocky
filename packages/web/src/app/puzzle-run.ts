import type { GambitClient } from '../api/client.js';
import type { I18nManager } from '../i18n/manager.js';
import { gradeMark } from '../ui/grade-mark.js';
import { el } from './dom.js';
import { readBank, rememberPuzzle } from './puzzle-bank.js';
import { loadPuzzles, puzzlesOf, themeName, type Puzzle, type Theme } from './puzzle-library.js';
import { puzzleNote, themeIdea } from './puzzle-notes.js';
import { mountSolverBoard, PuzzleSolver, sideToMove } from './puzzle-solver.js';
import { newSeed, placeOf, readStreaks, runOf, runPath, saveStreaks, sentRun, type Run } from './puzzle-streak.js';
import { solutionChips, solverWords } from './puzzle-words.js';
import { analysisPath } from './router.js';
import { didExercise } from './training-day.js';

export type PuzzleSet = { readonly of: 'streak' } | { readonly of: 'missed' } | { readonly of: 'theme'; readonly theme: Theme };
export interface PuzzleRunOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  /** Settles once the saved sign-in has been tried. */
  readonly restored: Promise<unknown>;
  readonly session: () => { readonly userId: string } | null;
  readonly set: PuzzleSet;
}

type State = 'loading' | 'failed' | 'open' | 'empty';
/** Long enough to see that the last move was right. */
const NEXT_MS = 550;
const SHOWN = 10;
/** A theme starts a little under the player's own level. */
const EASIER = 200;

/** Puzzles one after another without a rating: a run until the first miss, one theme, or those missed before (ADR-0197). */
export function mountPuzzleRun({ doc, root: page, client, i18n, restored, session, set }: PuzzleRunOptions) {
  const win = doc.defaultView!;
  const streak = set.of === 'streak';
  const sent = streak ? sentRun(win.location.search) : null;
  let state: State = 'loading';
  let rows: readonly Puzzle[] = [];
  /** What is still to come, the open one first; a run is kept whole. */
  let queue: readonly Puzzle[] = [];
  let run: Run = { seed: '', solved: 0, skippedAt: null, beat: null };
  let best = 0;
  /** The best before this run began. */
  let toBeat = 0;
  /** How a run ended: the wrong move, or nothing where the player gave up or came to the end of it. */
  let over: { readonly wrong: string | null } | null = null;
  let inARow = 0;
  let mended = 0;
  let puzzle: Puzzle | undefined;
  /** Every puzzle of the theme. */
  let all: readonly Puzzle[] = [];
  let shared = '';
  let owner: string | undefined;
  let started = false;
  let disposed = false;
  let loads = 0;
  let timer: number | undefined;
  let draw = (): void => {};
  let tearDown = (): void => {};

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;
  const current = (): Puzzle | undefined => (streak ? queue[placeOf(run)] : queue[0]);

  const solver = new PuzzleSolver(win, {
    settled(solved) {
      const id = solver.puzzle!.id;
      didExercise(win, 'puzzles', id);
      rememberPuzzle(win, owner, id, solved);
      inARow = solved ? inARow + 1 : 0;
      if (solved) mended++;
      if (!streak) return;
      if (solved) {
        run = { ...run, solved: run.solved + 1 };
        best = Math.max(best, run.solved);
        saveStreaks(win, { best, before: toBeat, run });
      } else end(solver.wrong);
    },
    changed() {
      draw();
      if (streak && !over && solver.phase === 'done') {
        win.clearTimeout(timer);
        timer = win.setTimeout(open, NEXT_MS);
      }
    },
  });

  function end(wrong: string | null): void {
    over = { wrong };
    saveStreaks(win, { best, before: best, run: null });
    // The address of a friend's run would start it again, with the answers known.
    win.history.replaceState(win.history.state, '', '/puzzles/streak');
    if (wrong !== null) solver.reveal();
  }

  /** Put the current puzzle on the board. */
  function open(): void {
    puzzle = current();
    solver.load(puzzle ? { id: puzzle[0], fen: puzzle[1], line: puzzle[2] } : null);
    state = puzzle ? 'open' : 'empty';
    if (!puzzle && streak) end(null);
    draw();
  }

  function next(): void {
    queue = queue.slice(1);
    open();
  }

  const left = (): readonly Puzzle[] => {
    const { solved } = readBank(win, owner);
    return all.filter(([id]) => !solved.has(id));
  };

  function skip(): void {
    rememberPuzzle(win, owner, solver.puzzle!.id, false);
    run = { ...run, skippedAt: run.solved };
    saveStreaks(win, { best, before: toBeat, run });
    open();
  }

  function startRun(from: Run, before = best): void {
    run = from;
    over = null;
    shared = '';
    toBeat = before;
    saveStreaks(win, { best, before, run });
    queue = runOf(rows, run.seed);
    open();
  }

  async function load(): Promise<void> {
    // Another player may sign in while the puzzles of this one are on their way.
    const mine = ++loads, stale = (): boolean => disposed || mine !== loads;
    started = true;
    owner = session()?.userId;
    state = 'loading';
    draw();
    try {
      rows = await loadPuzzles();
      if (stale()) return;
      if (streak) {
        const kept = readStreaks(win);
        best = kept.best;
        if (kept.run && (!sent || sent.seed === kept.run.seed)) startRun(kept.run, kept.before);
        else startRun(sent ?? { seed: newSeed(), solved: 0, skippedAt: null, beat: null });
        return;
      }
      const { solved, missed } = readBank(win, owner);
      if (set.of === 'theme') {
        const level = owner === undefined ? 0 : await client.puzzles.player().then(({ rating }) => rating - EASIER, () => 0);
        if (stale()) return;
        all = puzzlesOf(rows, set.theme);
        const unsolved = left();
        queue = [...unsolved.filter(([, , , rating]) => rating >= level), ...unsolved.filter(([, , , rating]) => rating < level).reverse()];
      } else {
        const elsewhere = owner === undefined ? [] : await client.puzzles.themes().then((known) => known.missed, () => []);
        if (stale()) return;
        const ids = new Set([...missed, ...elsewhere.filter((id) => !solved.has(id))]);
        queue = rows.filter(([id]) => ids.has(id)).sort((a, b) => a[3] - b[3]);
      }
      open();
    } catch {
      if (stale()) return;
      state = 'failed';
      draw();
    }
  }

  function share(): void {
    const link = win.location.origin + runPath(run.seed, run.solved);
    void Promise.resolve(win.navigator.clipboard?.writeText(link) ?? Promise.reject(new Error('no clipboard'))).then(
      () => { shared = t('The link is copied. Your friend gets the same puzzles.', 'نُسخ الرابط. ستظهر لصديقك الألغاز نفسها.'); },
      () => { shared = link; },
    ).then(() => { if (!disposed) draw(); });
  }

  const heading = (): string => (set.of === 'streak' ? t('Puzzle streak', 'سلسلة الألغاز') : set.of === 'missed' ? t('Puzzles you missed', 'ألغاز فاتتك') : themeName(set.theme, ar()));

  function build(): void {
    doc.title = i18n.t('publicDocument.documentTitle', { page: heading(), brand: i18n.t('shell.brand') });
    const button = (text: string, act: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls }, text);
      made.addEventListener('click', act);
      return made;
    };
    const boardEl = el(doc, 'section', { id: 'puzzle-set-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });

    const figure = (): readonly [HTMLElement, HTMLElement, HTMLElement] => {
      const name = el(doc, 'dt'), value = el(doc, 'dd');
      return [el(doc, 'div', {}, name, value), name, value];
    };
    const figures = [figure(), figure(), figure()] as const;
    const counts = el(doc, 'dl', { class: 'learn-counts' }, ...figures.map(([box]) => box));
    const ladder = el(doc, 'ol', { class: 'puzzle-recent puzzle-ladder', 'aria-label': t('Levels of the puzzles in this run', 'مستويات ألغاز هذه السلسلة') });

    const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' });
    const title = el(doc, 'strong');
    const said = el(doc, 'p', { role: 'status' });
    const bubble = el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, badge, title), said);

    const help = button(t('Hint', 'تلميح'), () => solver.hint());
    const pass = button(t('Skip this one', 'تخطَّ هذا اللغز'), skip);
    const show = button(streak ? t('Give up', 'استسلم') : t('Show the solution', 'اعرض الحل'), () => solver.reveal());
    const forward = button(t('Next puzzle', 'اللغز التالي'), next, 'button primary');
    const anew = button(t('New run', 'سلسلة جديدة'), () => startRun({ seed: newSeed(), solved: 0, skippedAt: null, beat: null }), 'button primary');
    const challenge = button(t('Challenge a friend', 'تحدَّ صديقًا'), share);
    const analyse = el(doc, 'a', { class: 'button' }, t('Analyse', 'حلّلها'));
    const retry = button(t('Try again', 'حاول مرة أخرى'), () => void load(), 'button primary');
    const repeat = button('', () => { queue = left().length ? left() : all; open(); }, 'button primary');
    const actions = el(doc, 'div', { class: 'rg-actions' }, help, pass, show, forward, anew, challenge, analyse, retry, repeat);

    const line = el(doc, 'div', { class: 'rg-line', dir: 'ltr', role: 'group', 'aria-label': t('The solution', 'الحل') });
    const idea = el(doc, 'p');
    const solution = el(doc, 'div', { class: 'rg-lab learn-solution' }, line, idea);
    const link = (href: string, route: string, text: string): HTMLElement => el(doc, 'a', { href, 'data-route': route }, text);
    const more = el(doc, 'nav', { class: 'puzzle-more', 'aria-label': t('More puzzles', 'ألغاز أخرى') }, link('/puzzles/themes', 'puzzle-themes', t('All themes', 'كل المواضيع')),
      ...(streak ? [] : [link('/puzzles/streak', 'puzzle-run', t('Puzzle streak', 'سلسلة الألغاز'))]),
      ...(set.of === 'missed' ? [] : [link('/puzzles/missed', 'puzzle-run', t('Puzzles you missed', 'ألغاز فاتتك'))]), link('/puzzles', 'puzzles', t('Rated puzzles', 'ألغاز بتقييم')));
    page.replaceChildren(boardEl, feedback, el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Puzzle', 'اللغز') },
      el(doc, 'h1', { id: 'puzzle-set-title' }, heading()), ...(set.of === 'theme' ? [el(doc, 'p', { class: 'puzzle-idea' }, themeIdea(set.theme, ar()))] : []),
      counts, ladder, bubble, actions, solution, more));
    const board = mountSolverBoard({ boardEl, feedbackEl: feedback, i18n, solver });

    function drawFigures(): void {
      const rating = puzzle?.[3], level: readonly [string, string] = [t('This puzzle', 'هذا اللغز'), rating === undefined ? '–' : ltr(String(rating))];
      const values: readonly (readonly [string, string])[] = streak
        ? [[t('In this run', 'في هذه السلسلة'), String(run.solved)], [t('Your best', 'أفضل سلسلة'), String(best)], run.beat === null ? level : [t('Your friend', 'صديقك'), String(run.beat)]]
        : set.of === 'theme' ? [[t('Solved', 'حللتها'), ltr(`${all.length - left().length}/${all.length}`)], [t('In a row', 'متتالية'), String(inARow)], level]
          : [[t('Left', 'الباقي'), String(queue.length - (solver.phase === 'done' ? 1 : 0))], [t('Put right', 'أصلحتها'), String(mended)], level];
      counts.hidden = state === 'loading' || state === 'failed';
      figures.forEach(([, name, value], i) => { [name.textContent, value.textContent] = values[i]!; });
      const place = placeOf(run), met = queue.slice(0, place + (over && current() ? 1 : 0));
      ladder.hidden = !streak || met.length === 0;
      if (ladder.hidden) return;
      ladder.classList.toggle('is-whole', over !== null);
      const chips = met.map(([, , , level_], i) => {
        const how = i === run.skippedAt ? 'is-skipped' : i === place ? 'is-missed' : 'is-solved';
        const word = { 'is-skipped': t('Skipped', 'تخطيته'), 'is-missed': t('Missed', 'لم يُحل'), 'is-solved': t('Solved', 'محلول') }[how];
        return el(doc, 'li', { class: how, 'aria-label': `${word}: ${level_}` }, String(level_));
      });
      ladder.replaceChildren(...(over ? chips : chips.slice(-SHOWN)));
    }

    function told(): string {
      if (state === 'loading') return t('Loading…', 'جارٍ التحميل…');
      if (state === 'failed') return t('The puzzles did not load.', 'تعذّر تحميل الألغاز.');
      if (over) return ending();
      if (state === 'empty') {
        return set.of === 'missed' ? t('Nothing to put right. The puzzles you miss anywhere on the site come here.', 'لا شيء لتصلحه. أي لغز يفوتك في الموقع يأتي إلى هنا.')
          : left().length ? t('That was the last one. Those you missed are still waiting.', 'كان هذا آخر لغز. الألغاز التي فاتتك ما زالت تنتظرك.')
            : t('You solved every puzzle of this theme.', 'حللت كل ألغاز هذا الموضوع.');
      }
      if (solver.phase === 'done') return solver.answered ? t(`Right. This puzzle is rated ${puzzle![3]}.`, `صحيح. تقييم هذا اللغز ${puzzle![3]}.`) : t('It will wait for you among the puzzles you missed.', 'سينتظرك بين الألغاز التي فاتتك.');
      const words = solverWords(solver, ar());
      return streak && placeOf(run) === 0 && solver.at === 0 ? `${words} ${t('Each puzzle is harder than the last, and the first mistake ends the run. You may skip one.', 'كل لغز أصعب من الذي قبله، وأول غلطة تنهي السلسلة. يمكنك تخطي لغز واحد.')}` : words;
    }

    function ending(): string {
      const wrong = over!.wrong ? t(`${ltr(over!.wrong)} was not the move.`, `${ltr(over!.wrong)} لم تكن النقلة الصحيحة.`) : '';
      const { solved, beat } = run;
      const record = solved > toBeat ? t(' A new best!', ' رقم جديد لك!') : solved < toBeat ? t(` Your best is ${toBeat}.`, ` أفضل سلسلة لك ${toBeat}.`) : '';
      const friend = beat === null ? '' : solved > beat ? t(` You beat your friend’s ${beat}.`, ` تفوقت على صديقك الذي وصل إلى ${beat}.`)
        : solved === beat ? t(` As far as your friend: ${beat}.`, ` مثل صديقك تمامًا: ${beat}.`) : t(` Your friend reached ${beat}.`, ` صديقك وصل إلى ${beat}.`);
      return (wrong + record + friend).trim();
    }

    let spoken = '';
    draw = () => {
      const { phase, answered } = solver, playing = state === 'open' && !over, asking = playing && phase === 'asking', done = state === 'open' && phase === 'done';
      drawFigures();
      badge.hidden = over !== null || state !== 'open' || (phase !== 'done' && answered === null);
      if (!badge.hidden) badge.replaceChildren(gradeMark(doc, answered === false ? 'blunder' : 'best'));
      title.textContent = over ? t(`You solved ${run.solved} in a row`, `حللت ${run.solved} على التوالي`)
        : state !== 'open' ? '' : done ? (answered ? t('Solved', 'أحسنت') : t('Missed this time', 'فاتتك هذه المرة')) : streak ? t(`Puzzle ${placeOf(run) + 1}`, `اللغز ${placeOf(run) + 1}`) : t('Your move', 'دورك');
      const text = shared || told();
      if (text !== spoken) said.replaceChildren(el(doc, 'span', {}, text));
      spoken = text;
      const focused = doc.activeElement;
      help.hidden = streak || !playing || done;
      help.disabled = !asking || solver.hinted;
      pass.hidden = !streak || !playing;
      pass.disabled = !asking || run.skippedAt !== null;
      show.hidden = !playing || done;
      show.disabled = !asking;
      forward.hidden = streak || !done;
      anew.hidden = challenge.hidden = !over;
      analyse.hidden = !done || (streak && !over);
      if (solver.puzzle) analyse.href = analysisPath({ fen: solver.puzzle.fen, flipped: sideToMove(solver.puzzle.fen) === 'black' });
      retry.hidden = state !== 'failed';
      repeat.hidden = state !== 'empty' || set.of !== 'theme';
      if (!repeat.hidden) repeat.textContent = left().length ? t('Solve those I missed', 'حل ما فاتني') : t('Solve them again', 'حلّها من جديد');
      board.paint(playing);
      solution.hidden = !done || (streak && !over);
      if (!solution.hidden) {
        solutionChips(doc, line, solver);
        idea.textContent = set.of === 'theme' ? '' : puzzleNote(puzzle![4], ar());
        idea.hidden = !idea.textContent;
      }
      const main = over ? anew : forward;
      if (!main.hidden && (focused === show || focused === doc.body || boardEl.contains(focused))) main.focus({ preventScroll: true });
      else if (focused === help && help.disabled && asking) show.focus({ preventScroll: true });
    };
    tearDown = () => board.dispose();
    draw();
  }

  build();
  const offLocale = i18n.onLocaleChange(() => { tearDown(); shared = ''; build(); });
  // The session may have been reported while it was being restored.
  const start = (): void => { if (!disposed && !started) void load(); };
  void restored.then(start, start);

  return {
    /** What is remembered belongs to whoever is signed in; an open run goes on. */
    onSessionChange(): void {
      if (disposed || !started || session()?.userId === owner) return;
      owner = session()?.userId;
      if (!streak) void load();
    },
    dispose(): void {
      disposed = true;
      win.clearTimeout(timer);
      offLocale();
      solver.dispose();
      tearDown();
      page.replaceChildren();
    },
  };
}
