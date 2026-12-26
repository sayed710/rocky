import { Position } from '@chess-platform/core';
import type { GambitClient } from '../api/client.js';
import type { PuzzleDifficulty, PuzzlePlayer, PuzzleTask } from '../api/models.js';
import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import { ApiError } from '../net/errors.js';
import { GRADE_COLORS, gradeMark } from '../ui/grade-mark.js';
import { mountBoard } from './board.js';
import { el } from './dom.js';
import { moveAudio } from './move-sounds.js';
import { motifs } from './puzzle-library.js';
import { puzzleNote } from './puzzle-notes.js';
import { lineSteps, type LineStep } from './review-tactics.js';
import { legalTargets } from './review-walk.js';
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

type State = 'signed-out' | 'loading' | 'failed' | 'asking' | 'watching' | 'done';

/** How long the reply, and each move of a shown solution, takes to come. */
const REPLY_MS = 450;
const SHOWN = 10;
const CHOICE_KEY = 'morphy.puzzles';
const DIFFICULTIES: readonly PuzzleDifficulty[] = ['easier', 'normal', 'harder'];

const signed = (change: number): string => (change > 0 ? `+${change}` : change < 0 ? `−${-change}` : '0');

/** Puzzles near the player's own level, one after another, each first answer rated by the server. */
export function mountPuzzleTrainer({ doc, root: page, client, i18n, restored, session }: PuzzleTrainerOptions) {
  const win = doc.defaultView!;
  const sounds = moveAudio(win);
  let state: State = 'loading';
  let task: PuzzleTask | null = null;
  let player: PuzzlePlayer | null = null;
  let steps: readonly LineStep[] = [];
  /** Moves of the solution on the board. */
  let at = 0;
  /** Another way to mate than the one listed. */
  let otherMate: LineStep | null = null;
  let hinted = false;
  let revealing = false;
  /** The first try, or the first help, settles how it went. */
  let answered: boolean | null = null;
  let change: number | null = null;
  /** The latest request. The next one waits for it, so that the server sees them in order. */
  let busy: Promise<void> = Promise.resolve();
  let saved: 'yes' | 'no' | 'trying' = 'yes';
  /** Counts what was asked for, so that only the reply to the latest is shown. */
  let asks = 0;
  let message = '';
  let owner: string | null = null;
  let started = false;
  let disposed = false;
  let timer: number | undefined;
  let draw = (): void => {};
  let tearDown = (): void => {};
  let [theme, difficulty] = remembered();

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;

  function remembered(): [string, PuzzleDifficulty] {
    try {
      const [kept = '', level] = (win.localStorage.getItem(CHOICE_KEY) ?? '').split(',');
      return [motifs.some(([key]) => key === kept) ? kept : '', DIFFICULTIES.find((name) => name === level) ?? 'normal'];
    } catch {
      return ['', 'normal'];
    }
  }

  async function load(): Promise<void> {
    const mine = ++asks;
    win.clearTimeout(timer);
    const user = session()?.userId ?? null;
    const changed = user !== owner;
    owner = user;
    started = true;
    task = answered = change = null;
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
      steps = lineSteps(got.puzzle.fen, got.puzzle.line, got.puzzle.line.length);
      at = 0;
      otherMate = null;
      hinted = revealing = false;
      message = '';
      state = 'asking';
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
    if (saved === 'no' && mine === asks) { save(); await busy; }
    if (!disposed && mine === asks && saved === 'yes') void load();
  }

  function settle(solved: boolean): void {
    if (answered !== null || !task) return;
    answered = solved;
    didExercise(win, 'puzzles', task.puzzle.id);
    save();
  }

  function save(): void {
    const answering = task!, { id } = answering.puzzle;
    if (saved === 'no') { saved = 'trying'; draw(); }
    busy = client.puzzles.answer(id, answered!).catch(async (error: unknown) => {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
      // Answered already, in another tab or in a request whose reply was lost: that answer stands.
      const now = await client.puzzles.player();
      return { player: now, change: now.recent.find((attempt) => attempt.id === id)?.change ?? null };
    }).then((outcome) => {
      if (disposed || task !== answering) return;
      saved = 'yes';
      ({ player, change } = outcome);
      if (change === null) message = t('Another puzzle was opened in another tab, so this one was not rated.', 'فُتح لغز آخر في علامة تبويب أخرى، فلم يُحتسب هذا اللغز.');
      draw();
    }, () => {
      if (disposed || task !== answering) return;
      saved = 'no';
      draw();
    });
  }

  const later = (run: () => void): void => {
    const asked = task;
    timer = win.setTimeout(() => { if (!disposed && task === asked) run(); }, REPLY_MS);
  };

  function step(): LineStep {
    const made = steps[at++]!;
    void sounds.play(made.san);
    return made;
  }

  function finish(): void {
    settle(true);
    state = 'done';
    draw();
  }

  function play(uci: string): void {
    if (!task || state !== 'asking') return;
    const expected = steps[at]!, made = lineSteps(at ? steps[at - 1]!.fen : task.puzzle.fen, [uci], 1)[0];
    if (!made) return;
    message = '';
    if (uci !== expected.uci) {
      if (mates(made)) {
        otherMate = made;
        void sounds.play(made.san);
        finish();
        return;
      }
      settle(false);
      message = t(`${ltr(made.san)} is not the move. Try again.`, `${ltr(made.san)} ليست النقلة الصحيحة. حاول مرة أخرى.`);
      draw();
      return;
    }
    hinted = false;
    step();
    if (at >= steps.length) { finish(); return; }
    state = 'watching';
    draw();
    later(() => {
      step();
      state = at >= steps.length ? 'done' : 'asking';
      draw();
    });
  }
  const mates = (made: LineStep): boolean => {
    const status = Position.fromFen(made.fen).status();
    return status.over && status.reason === 'checkmate';
  };

  function hint(): void {
    settle(false);
    hinted = true;
    message = '';
    draw();
  }
  function reveal(): void {
    settle(false);
    message = '';
    revealing = true;
    state = 'watching';
    const on = (): void => {
      step();
      if (at >= steps.length) state = 'done';
      else later(on);
      draw();
    };
    on();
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

    const help = button(t('Hint', 'تلميح'), hint);
    const show = button(t('Show the solution', 'اعرض الحل'), reveal);
    const forward = button(t('Next puzzle', 'اللغز التالي'), () => void advance(), 'button primary');
    const again = button(t('Save the result', 'احفظ النتيجة'), () => { if (saved === 'no') save(); });
    const retry = button(t('Try again', 'حاول مرة أخرى'), () => void load(), 'button primary');
    const signIn = el(doc, 'a', { class: 'button primary', href: '#auth' }, t('Sign in', 'سجّل الدخول'));
    const analyse = el(doc, 'a', { class: 'button' }, t('Analyse', 'حلّلها'));
    const actions = el(doc, 'div', { class: 'rg-actions' }, help, show, forward, analyse, again, retry, signIn);

    const line = el(doc, 'div', { class: 'rg-line', dir: 'ltr', role: 'group', 'aria-label': t('The solution', 'الحل') });
    const idea = el(doc, 'p');
    const solution = el(doc, 'div', { class: 'rg-lab learn-solution' }, line, idea);

    const select = (name: string, options: readonly (readonly [string, string])[], value: string): readonly [HTMLElement, HTMLSelectElement] => {
      const made = el(doc, 'select', { class: 'input' }, ...options.map(([key, text]) => el(doc, 'option', { value: key }, text)));
      made.value = value;
      return [el(doc, 'label', {}, name, made), made];
    };
    const [themeBox, themes] = select(t('Theme', 'الموضوع'),
      [['', t('All themes', 'كل المواضيع')], ...motifs.map(([key, arabic, en]) => [key, t(en, arabic)] as const)], theme);
    const [levelBox, level] = select(t('Difficulty', 'الصعوبة'),
      [['easier', t('Easier than my level', 'أسهل من مستواي')], ['normal', t('At my level', 'على مستواي')], ['harder', t('Harder than my level', 'أصعب من مستواي')]], difficulty);
    const choices = el(doc, 'div', { class: 'puzzle-choices' }, themeBox, levelBox);
    choices.addEventListener('change', () => choose(themes.value, level.value as PuzzleDifficulty));
    const library = el(doc, 'a', { href: '/puzzles/library', 'data-route': 'puzzle-library' }, t('Practise without a rating', 'تدرّب دون تقييم'));

    const side = el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Puzzle', 'اللغز') },
      el(doc, 'h1', { id: 'puzzle-trainer-title' }, t('Puzzles at your level', 'ألغاز على مستواك')), counts, recent, bubble, actions, solution, choices, el(doc, 'p', {}, library));
    page.replaceChildren(boardEl, feedback, side);

    let targets = new Map<string, string[]>();
    const board = mountBoard({ boardEl, feedbackEl: feedback }, {
      i18n, playerColor: null, onMove: play,
      oracle: { setPosition: () => {}, destinations: (from) => (targets.get(from) ?? []) as Square[] },
    });

    let drawn = '';
    function paint(): void {
      const key = [task?.puzzle.id, state, at, hinted, message].join();
      if (drawn === key) return;
      drawn = key;
      board.setInputEnabled(state === 'asking');
      if (!task) { board.setPlayerColor(null); return; }
      const { fen } = task.puzzle;
      const color = fen.split(' ')[1] === 'w' ? 'white' : 'black';
      board.setOrientation(color);
      board.setPlayerColor(color);
      board.setLastMove(null, null);
      const shown = otherMate && state === 'done' ? otherMate : steps[at - 1];
      const position = shown?.fen ?? fen;
      targets = legalTargets(position);
      board.setPosition(position);
      if (state === 'asking' && hinted) {
        const from = steps[at]!.uci.slice(0, 2);
        board.view.showVerdict(from + from, '', GRADE_COLORS['best']!, false, false);
      } else if (shown) {
        const mine = shown.byMover;
        board.view.showVerdict(shown.uci, mine && answered !== false ? 'best' : '', mine && answered !== false ? GRADE_COLORS['best']! : 'var(--last)', shown.san.startsWith('O-O'));
      }
    }

    function words(): string {
      const kept = saved === 'yes' ? '' : saved === 'trying' ? t(' Saving the result…', ' جارٍ حفظ النتيجة…')
        : t(' The result was not saved, so your rating did not change.', ' لم تُحفظ النتيجة، فلم يتغير تقييمك.');
      return told() + kept;
    }

    function told(): string {
      const white = task?.puzzle.fen.split(' ')[1] === 'w';
      switch (state) {
        case 'signed-out': return t('Sign in, or play as a guest, and get puzzles that follow your level.', 'سجّل الدخول أو العب كضيف، وستأتيك ألغاز تتبع مستواك.');
        case 'loading': return t('Loading…', 'جارٍ التحميل…');
        case 'failed': return t('The puzzle did not load.', 'تعذّر تحميل اللغز.');
        case 'watching': return revealing ? t('Watch the solution.', 'تابع الحل.') : t('Right. Keep going.', 'صحيح. أكمل.');
        case 'done': {
          const names = motifs.filter(([key]) => task!.puzzle.themes.includes(key)).map(([, arabic, en]) => t(en, arabic)).join(t(', ', '، '));
          return t(`This puzzle is rated ${task!.puzzle.rating}.`, `تقييم هذا اللغز ${task!.puzzle.rating}.`) + (names && ` ${names}.`) + (message && ` ${message}`);
        }
        case 'asking': {
          if (message) return message;
          if (hinted) return t(`Move the piece on ${ltr(steps[at]!.uci.slice(0, 2))}.`, `حرّك القطعة الموجودة على ${ltr(steps[at]!.uci.slice(0, 2))}.`);
          if (at) return t('Right. What comes next?', 'صحيح. ما النقلة التالية؟');
          return white ? t('Find the best move for White.', 'ابحث عن أفضل نقلة للأبيض.') : t('Find the best move for Black.', 'ابحث عن أفضل نقلة للأسود.');
        }
      }
    }

    function drawSolution(): void {
      solution.hidden = state !== 'done';
      if (state !== 'done') return;
      line.replaceChildren(...steps.map((made, i) => {
        const chip = button(made.san, () => { otherMate = null; at = i + 1; draw(); line.querySelectorAll('button')[i]?.focus({ preventScroll: true }); }, '');
        if (!otherMate && i === at - 1) chip.setAttribute('aria-current', 'step');
        return chip;
      }));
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
      const asking = state === 'asking', open = task !== null;
      drawPlayer();
      badge.hidden = !open || (state !== 'done' && answered === null);
      if (!badge.hidden) badge.replaceChildren(gradeMark(doc, answered === false ? 'blunder' : 'best'));
      title.textContent = state === 'done' ? (answered ? t('Solved', 'أحسنت') : t('Missed this time', 'فاتتك هذه المرة'))
        : open ? t('Your move', 'دورك') : state === 'signed-out' ? t('Puzzles that follow you', 'ألغاز تتبع مستواك') : '';
      moved.textContent = change === null ? '' : ltr(signed(change));
      moved.classList.toggle('is-missed', answered === false);
      const text = words();
      if (text !== spoken) said.replaceChildren(el(doc, 'span', {}, text));
      spoken = text;
      const focused = doc.activeElement;
      help.hidden = show.hidden = state !== 'asking' && state !== 'watching';
      help.disabled = !asking || hinted;
      show.disabled = !asking;
      forward.hidden = analyse.hidden = state !== 'done';
      if (task) analyse.href = analysisPath({ fen: task.puzzle.fen, flipped: task.puzzle.fen.split(' ')[1] === 'b' });
      retry.hidden = state !== 'failed';
      again.hidden = saved === 'yes' || (state !== 'asking' && state !== 'done');
      signIn.hidden = state !== 'signed-out';
      choices.hidden = state === 'signed-out';
      paint();
      drawSolution();
      // The pressed button is switched off while the solution plays, which drops its focus.
      if (state === 'done' && (focused === show || focused === doc.body || boardEl.contains(focused))) forward.focus({ preventScroll: true });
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
      win.clearTimeout(timer);
      offLocale();
      tearDown();
      sounds.close();
      page.replaceChildren();
    },
  };
}
