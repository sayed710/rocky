import type { GambitClient } from '../api/client.js';
import type { PuzzleThemes } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { el } from './dom.js';
import { miniBoard } from './mini-board.js';
import { readBank } from './puzzle-bank.js';
import { isTheme, loadPuzzles, puzzlesOf, themeGroups, themeName, type Puzzle } from './puzzle-library.js';
import { themeIdea } from './puzzle-notes.js';
import { readStreaks } from './puzzle-streak.js';
import { ratingGraph } from './rating-graph.js';
import { lineSteps } from './review-tactics.js';

export interface PuzzleThemesOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  /** Settles once the saved sign-in has been tried. */
  readonly restored: Promise<unknown>;
  readonly session: () => { readonly userId: string } | null;
}

type Result = PuzzleThemes['themes'][number];
/** 0 is everything. */
const RANGES = [30, 90, 0] as const;
/** Fewer answers than this say nothing about a theme. */
const ENOUGH = 3;
const SHOWN = 5;
/** They say when a puzzle came up and not what it asks for. */
const PHASES: readonly string[] = ['opening', 'middlegame', 'endgame'];

/** The themes that stand out from the player's own level, the furthest first. */
export function standOut({ themes, performance }: PuzzleThemes): { readonly strong: readonly Result[]; readonly weak: readonly Result[] } {
  const level = performance ?? 0;
  const known = themes.filter(({ theme, played }) => played >= ENOUGH && isTheme(theme) && !PHASES.includes(theme)).sort((a, b) => b.performance - a.performance);
  return { strong: known.filter((one) => one.performance > level).slice(0, SHOWN), weak: known.filter((one) => one.performance < level).reverse().slice(0, SHOWN) };
}

/** Every theme of the puzzles, and how the player does in each of them (ADR-0197). */
export function mountPuzzleThemes({ doc, root, client, i18n, restored, session }: PuzzleThemesOptions) {
  const win = doc.defaultView!;
  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;
  let known: PuzzleThemes | null = null;
  let state: 'loading' | 'signed-out' | 'failed' | 'known' = 'loading';
  let range: (typeof RANGES)[number] = 0;
  let rows: readonly Puzzle[] | null = null;
  let rowsFailed = false;
  let owner: string | undefined;
  let started = false;
  let asks = 0;
  let disposed = false;

  const top = el(doc, 'div', { class: 'pt-top' });
  const me = el(doc, 'section', { class: 'pt-me rating-stats', 'aria-labelledby': 'pt-me-title' });
  const list = el(doc, 'div');
  root.replaceChildren(top, me, list);

  const link = (href: string, route: string, cls: string, ...inside: (Node | string)[]): HTMLElement => el(doc, 'a', { href, class: cls, 'data-route': route }, ...inside);
  const button = (text: string, act: () => void, attrs: Record<string, string> = {}): HTMLButtonElement => {
    const made = el(doc, 'button', { type: 'button', class: 'button', ...attrs }, text);
    made.addEventListener('click', act);
    return made;
  };

  async function study(): Promise<void> {
    const mine = ++asks;
    started = true;
    owner = session()?.userId;
    if (owner === undefined) { known = null; state = 'signed-out'; drawMe(); return; }
    // The figures of another period stay until the new ones are here.
    if (!known) state = 'loading';
    drawMe();
    try {
      const got = await client.puzzles.themes(range || undefined);
      if (disposed || mine !== asks) return;
      known = got;
      state = 'known';
    } catch {
      if (disposed || mine !== asks) return;
      known = null;
      state = 'failed';
    }
    drawMe();
  }

  async function library(): Promise<void> {
    rowsFailed = false;
    drawList();
    try { rows = await loadPuzzles(); } catch { rowsFailed = true; }
    if (!disposed) drawList();
  }

  function drawTop(): void {
    const { best, run } = readStreaks(win), open = run !== null && run.solved > 0;
    top.replaceChildren(
      el(doc, 'div', { class: 'pt-streak' }, el(doc, 'div', {}, el(doc, 'strong', {}, t('Puzzle streak', 'سلسلة الألغاز')),
        el(doc, 'p', {}, t('Every puzzle is harder than the last. How far can you go without a mistake?', 'كل لغز أصعب من الذي قبله. إلى أين تصل دون غلطة؟'))),
      ...(best ? [el(doc, 'p', { class: 'pt-best' }, el(doc, 'strong', {}, String(best)), t('your best', 'أفضل سلسلة لك'))] : []),
      link('/puzzles/streak', 'puzzle-run', 'button primary', open ? t(`Go on from ${run.solved}`, `أكمل من ${run.solved}`) : t('Start a run', 'ابدأ سلسلة'))));
  }

  function drawMe(): void {
    const title = el(doc, 'h3', { id: 'pt-me-title' }, t('Your strengths and weaknesses', 'نقاط قوتك وضعفك'));
    const say = (...inside: (Node | string)[]): void => me.replaceChildren(title, el(doc, 'p', { class: 'pt-say', role: 'status' }, ...inside));
    if (state === 'loading') return say(t('Loading…', 'جارٍ التحميل…'));
    if (state === 'signed-out') return say(t('Sign in, or play as a guest, and rated puzzles will show what you are good at and what to work on. ', 'سجّل الدخول أو العب كضيف، وستُظهر لك الألغاز بتقييم ما تتقنه وما يحتاج إلى تدريب. '), el(doc, 'a', { href: '#auth' }, t('Sign in', 'سجّل الدخول')));
    if (state === 'failed') return say(t('Your results did not load. ', 'تعذّر تحميل نتائجك. '), button(t('Try again', 'حاول مرة أخرى'), () => void study()));
    const got = known!, focused = [...me.querySelectorAll('.watch-tabs button')].indexOf(doc.activeElement!);
    if (!got.played && !range) return say(t('Solve a few rated puzzles, and this shows what you are good at and what to work on. ', 'حل بعض الألغاز بتقييم، وسيظهر هنا ما تتقنه وما يحتاج إلى تدريب. '), link('/puzzles', 'puzzles', '', t('Rated puzzles', 'ألغاز بتقييم')));
    const names: Record<number, string> = { 30: t('30 days', '30 يومًا'), 90: t('90 days', '90 يومًا'), 0: t('Always', 'كل الوقت') };
    const tabs = el(doc, 'div', { class: 'watch-tabs', role: 'group', 'aria-label': t('Period', 'المدة') }, ...RANGES.map((days) => button(names[days]!, () => { range = days; void study(); }, { class: '', 'aria-pressed': String(days === range) })));
    const head = el(doc, 'div', { class: 'rt-head' }, title, tabs);
    if (got.played) me.replaceChildren(head, figures(got), ratingGraph(doc, i18n, got.history), ...results(got));
    else me.replaceChildren(head, el(doc, 'p', { class: 'pt-say', role: 'status' }, t('No rated puzzles in this period.', 'لا ألغاز بتقييم في هذه المدة.')));
    if (focused >= 0) me.querySelectorAll<HTMLElement>('.watch-tabs button')[focused]?.focus({ preventScroll: true });
  }

  function figures({ played, solved, performance, missed }: PuzzleThemes): HTMLElement {
    const fact = (name: string, value: Node | string): HTMLElement => el(doc, 'div', {}, el(doc, 'dt', {}, name), el(doc, 'dd', {}, el(doc, 'strong', {}, value)));
    return el(doc, 'dl', { class: 'rt-facts pt-facts' },
      fact(t('Solved at the first try', 'حللتها من أول مرة'), `${Math.round(solved / played * 100)}% ${ltr(`(${solved}/${played})`)}`),
      fact(t('Level of these results', 'المستوى الذي تدل عليه'), String(performance)),
      ...(missed.length ? [fact(t('Missed', 'فاتتك'), link('/puzzles/missed', 'puzzle-run', '', t('Solve them now', 'حلّها الآن')))] : []));
  }

  function results(got: PuzzleThemes): HTMLElement[] {
    const { strong, weak } = standOut(got), level = got.performance!;
    if (!strong.length && !weak.length) return [el(doc, 'p', { class: 'pt-say' }, t('A few more puzzles, and the themes begin to tell you apart.', 'حل بضعة ألغاز أخرى، وستظهر الفروق بين المواضيع.'))];
    const most = Math.max(...[...strong, ...weak].map((one) => Math.abs(one.performance - level)));
    const row = (one: Result, toWork: boolean): HTMLElement => {
      const gap = one.performance - level;
      return el(doc, 'li', {}, link(`/puzzles/themes/${one.theme}`, 'puzzle-run', 'pt-row', el(doc, 'strong', {}, themeName(one.theme, ar())),
        el(doc, 'b', {}, ltr(gap > 0 ? `+${gap}` : `−${-gap}`)), el(doc, 'span', { class: 'pt-bar', 'aria-hidden': 'true' }, el(doc, 'i', { style: `inline-size:${Math.max(4, Math.abs(gap) / most * 100)}%` })),
        el(doc, 'small', {}, t(`${one.solved} of ${one.played} solved`, `حللت ${one.solved} من ${one.played}`)), el(doc, 'small', { class: 'pt-go' }, toWork ? t('Work on it', 'درّبه') : t('More of it', 'المزيد منه'))));
    };
    const side = (cls: string, name: string, ones: readonly Result[], none: string): HTMLElement =>
      el(doc, 'section', { class: cls }, el(doc, 'h4', {}, name), ones.length ? el(doc, 'ul', {}, ...ones.map((one) => row(one, cls === 'pt-weak'))) : el(doc, 'p', { class: 'pt-say' }, none));
    return [
      el(doc, 'div', { class: 'pt-sides' },
        side('pt-weak', t('Work on these', 'هذه تحتاج إلى تدريب'), weak, t('Nothing stands out below your level.', 'لا شيء أقل من مستواك بوضوح.')),
        side('pt-strong', t('What you do best', 'أفضل ما عندك'), strong, t('Nothing stands out above your level yet.', 'لا شيء أعلى من مستواك بوضوح حتى الآن.'))),
      el(doc, 'p', { class: 'pt-say' }, t('The numbers compare each theme with your results as a whole. A theme needs three answers to count.', 'تقارن الأرقام كل موضوع بنتائجك كلها. لا يُحسب موضوع قبل ثلاثة ألغاز منه.')),
    ];
  }

  function drawList(): void {
    if (!rows) {
      list.replaceChildren(el(doc, 'p', { class: 'pt-say', role: 'status' }, rowsFailed ? t('The puzzles did not load. ', 'تعذّر تحميل الألغاز. ') : t('Loading the puzzles…', 'جارٍ تحميل الألغاز…'),
        ...(rowsFailed ? [button(t('Try again', 'حاول مرة أخرى'), () => void library())] : [])));
      return;
    }
    const { solved } = readBank(win, owner);
    list.replaceChildren(...themeGroups.map(({ id, name, themes }) => el(doc, 'section', { class: 'endgame-group' }, el(doc, 'h3', {}, name[ar() ? 0 : 1]),
      el(doc, 'ul', { class: 'endgame-cards' }, ...themes.map(([theme]) => {
        const puzzles = puzzlesOf(rows!, theme), done = puzzles.filter(([one]) => solved.has(one)).length, [, fen, line] = puzzles[0]!;
        // A mate is known by how it ends, anything else by where it begins.
        const ends = id === 'patterns' ? lineSteps(fen, line, line.length).at(-1) : undefined;
        return el(doc, 'li', {}, link(`/puzzles/themes/${theme}`, 'puzzle-run', 'endgame-card',
          miniBoard(doc, ends?.fen ?? fen, ends && { lastMove: ends.uci }, fen.split(' ')[1] === 'b'),
          el(doc, 'strong', {}, themeName(theme, ar())), el(doc, 'span', { class: 'pt-idea' }, themeIdea(theme, ar())),
          el(doc, 'span', { class: done ? 'endgame-tick is-clean' : 'endgame-tick' }, done ? t(`Solved ${ltr(`${done}/${puzzles.length}`)}`, `حللت ${ltr(`${done}/${puzzles.length}`)}`) : t(`${puzzles.length} puzzles`, `عدد الألغاز ${puzzles.length}`))));
      })))));
  }

  const drawAll = (): void => { drawTop(); drawMe(); drawList(); };
  drawTop();
  drawMe();
  void library();
  const start = (): void => { if (!disposed && !started) void study().then(() => { if (!disposed) drawList(); }); };
  void restored.then(start, start);
  const offLocale = i18n.onLocaleChange(drawAll);

  return {
    onSessionChange(): void {
      if (disposed || !started || session()?.userId === owner) return;
      known = null;
      void study();
      drawList();
    },
    dispose(): void {
      disposed = true;
      offLocale();
      root.replaceChildren();
    },
  };
}
