import type { GambitClient } from '../api/client.js';
import type { MistakeSet, PuzzlePlayer } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { dateLocale } from '../i18n/metadata.js';
import { el } from './dom.js';
import { ENDGAMES } from './endgame-catalog.js';
import { rememberedInsights, type Slip } from './insight-slips.js';
import { miniBoard } from './mini-board.js';
import { OPENINGS } from './opening-catalog.js';
import { solvedIn } from './practice-progress.js';
import {
  daysInARow, didExercise, doneOf, endgameOfTheDay, fitSteps, isDone, isFinished, localDay, MINUTES, nextStep, openingOfTheDay, planDay, planFor, readTraining,
  slipId, slipsOfTheDay, stepPosition, TRAINED, type Minutes, type Step,
} from './training-day.js';
import { daysWord, stepMinutes, stepName, stepPath, stepReason } from './training-words.js';

export interface TrainingPageOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  /** Settles once the saved sign-in has been tried. */
  readonly restored: Promise<unknown>;
  readonly session: () => { readonly userId: string } | null;
  /** The puzzle of the day opens over this page. */
  readonly daily: { open(): void; solved(): Promise<boolean> };
}

const WEEK = 7;
const DAY_MS = 86_400_000;
const RATING_STEP = 100;
/** Goals are a few steps away, never the whole mountain. */
const goalAfter = (count: number, all: number): number => Math.min(all, [3, 5, 10, 20, 30, 50, 75, 100].find((goal) => goal > count) ?? all);

/** Today's training: a short plan made of what this player needs, the days kept up, and the next goal of each skill (ADR-0196). */
export function mountTrainingPage({ doc, root, client, i18n, restored, session, daily }: TrainingPageOptions) {
  const win = doc.defaultView!;
  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;
  let puzzles: PuzzlePlayer | null = null;
  let mistakes: MistakeSet | null = null;
  let slips: readonly Slip[] = [];
  let known = false;
  let run = 0;
  let disposed = false;

  const top = el(doc, 'div', { class: 'tr-top' });
  const plan = el(doc, 'section', { class: 'tr-plan', 'aria-busy': 'true' });
  const skills = el(doc, 'section', { class: 'tr-skills' });
  root.replaceChildren(top, plan, skills);

  const learned = (): { readonly openings: number; readonly lines: number; readonly endgames: number } => ({
    openings: solvedIn(win, 'openings').size, lines: OPENINGS.reduce((sum, { lines }) => sum + lines.length, 0), endgames: solvedIn(win, 'endgames').size,
  });

  /** Ask what there is to know about the player, and make today's plan if there is none. */
  async function load(): Promise<void> {
    const mine = ++run, signedIn = session() !== null;
    const [player, due, solved] = await Promise.all([
      signedIn ? client.puzzles.player().catch(() => null) : null,
      signedIn ? client.mistakes.due().catch(() => null) : null,
      daily.solved().catch(() => false),
    ]);
    if (disposed || mine !== run) return;
    puzzles = player;
    mistakes = due;
    slips = rememberedInsights(win)?.slips ?? [];
    if (solved) didExercise(win, 'daily', 'solved');
    const { today, minutes } = readTraining(win), account = session()?.userId;
    if (!today.steps.length || today.owner !== account) make(minutes);
    else {
      const steps = fitSteps(today, { slips: slips.filter((slip) => !today.did.slips?.includes(slipId(slip))).length, mistakes: due?.due });
      if (steps.length !== today.steps.length || steps.some(({ count }, i) => count !== today.steps[i]!.count)) planDay(win, minutes, steps, account);
    }
    known = true;
    draw();
  }

  function make(minutes: Minutes): void {
    const day = localDay(), { did } = readTraining(win).today;
    planDay(win, minutes, planFor(day, minutes, {
      slips: slips.length, due: mistakes?.due ?? 0,
      opening: openingOfTheDay(day, solvedIn(win, 'openings'), rememberedInsights(win)?.fix, did), endgame: endgameOfTheDay(day, solvedIn(win, 'endgames'), did),
    }), session()?.userId);
  }

  function draw(): void {
    drawTop();
    drawPlan();
    drawSkills();
  }

  function drawTop(): void {
    const training = readTraining(win), { today, finished, minutes } = training, inARow = daysInARow(training);
    const best = finished.reduce((longest, day) => Math.max(longest, daysInARow({ ...training, today: { ...today, day } })), 0);
    const week = Array.from({ length: WEEK }, (_, i) => today.day - WEEK + 1 + i);
    const format = (day: number, options: Intl.DateTimeFormatOptions): string => new Date(day * DAY_MS).toLocaleDateString(dateLocale(i18n.locale), { ...options, timeZone: 'UTC' });
    const focused = [...top.querySelectorAll('.watch-tabs button')].indexOf(doc.activeElement!);
    top.replaceChildren(
      el(doc, 'div', { class: 'tr-streak' }, el(doc, 'strong', {}, daysWord(inARow, ar())),
        el(doc, 'span', {}, inARow ? t('of training in a row', 'تدريب على التوالي') : t('Finish today’s plan to start a streak.', 'أنهِ خطة اليوم لتبدأ سلسلة.')),
        ...(best > inARow ? [el(doc, 'small', {}, t(`Your longest: ${daysWord(best, false)}`, `أطول سلسلة لك: ${daysWord(best, true)}`))] : [])),
      el(doc, 'ol', { class: 'tr-week', 'aria-label': t('The last seven days', 'آخر سبعة أيام') }, ...week.map((day) => {
        const done = finished.includes(day);
        return el(doc, 'li', { class: `${done ? 'is-done' : ''}${day === today.day ? ' is-today' : ''}`, 'aria-label': `${format(day, { weekday: 'long' })}: ${done ? t('finished', 'اكتمل') : t('not finished', 'لم يكتمل')}` },
          el(doc, 'small', { 'aria-hidden': 'true' }, format(day, { weekday: 'short' })), el(doc, 'i', { 'aria-hidden': 'true' }, done ? '✓' : ''));
      })),
      el(doc, 'div', { class: 'tr-minutes' }, el(doc, 'span', { id: 'tr-minutes' }, t('Time a day', 'الوقت كل يوم')),
        el(doc, 'div', { class: 'watch-tabs', role: 'group', 'aria-labelledby': 'tr-minutes' }, ...MINUTES.map((one) => {
          const made = el(doc, 'button', { type: 'button', 'aria-pressed': String(one === minutes) }, t(`${one} min`, `${one} دقيقة`));
          made.disabled = !known;
          made.addEventListener('click', () => { if (one !== readTraining(win).minutes) make(one); });
          return made;
        }))));
    if (focused >= 0) top.querySelectorAll<HTMLElement>('.watch-tabs button')[focused]?.focus();
  }

  function drawPlan(): void {
    const training = readTraining(win), { today } = training, next = nextStep(today);
    plan.setAttribute('aria-busy', String(!today.steps.length));
    if (!today.steps.length) { plan.replaceChildren(el(doc, 'p', { class: 'cast-hint', role: 'status' }, t('Making your plan…', 'نجهّز خطتك…'))); return; }
    const kept = plan.contains(doc.activeElement);
    plan.replaceChildren(
      ...(isFinished(today) ? [el(doc, 'div', { class: 'tr-over', role: 'status' }, el(doc, 'strong', {}, t('That is all for today. Well done.', 'انتهى تدريب اليوم. أحسنت.')),
        el(doc, 'span', {}, t('A new plan comes tomorrow. Until then, play.', 'خطة جديدة تأتيك غدًا. حتى ذلك الحين، العب.')), el(doc, 'a', { class: 'button primary', href: '/', 'data-route': 'lobby' }, t('Play a game', 'العب مباراة')))] : []),
      el(doc, 'ol', { class: 'tr-steps' }, ...today.steps.map((step) => row(step, step === next))),
      ...(slips.length || !known ? [] : [el(doc, 'p', { class: 'tr-more' }, t('Let the site read your games, and the plan will be made of your own mistakes.', 'دع الموقع يقرأ مبارياتك، وستُبنى الخطة من أخطائك أنت.'), ' ',
        el(doc, 'a', { href: '/insights', 'data-route': 'insights' }, t('Study my games', 'حلّل مبارياتي')))]));
    if (kept) plan.querySelector<HTMLElement>('.primary')?.focus({ preventScroll: true });
  }

  function row(step: Step, next: boolean): HTMLElement {
    const { today } = readTraining(win), done = isDone(today, step), made = doneOf(today, step), path = stepPath(step);
    const position = stepPosition(step, slipsOfTheDay(slips, today));
    const text = done ? t('Again', 'مرة أخرى') : made ? t('Go on', 'أكمل') : t('Start', 'ابدأ');
    const cls = `button${next ? ' primary' : ''}`, label = `${text}: ${stepName(step, ar())}`;
    const go = path ? el(doc, 'a', { class: cls, href: path, 'aria-label': label }, text) : el(doc, 'button', { type: 'button', class: cls, 'aria-label': label }, text);
    if (!path) go.addEventListener('click', daily.open);
    const side = step.kind === 'openings' && OPENINGS.find(({ id }) => id === step.id)?.side === 'b';
    return el(doc, 'li', { class: `tr-step${done ? ' is-done' : next ? ' is-next' : ''}` },
      el(doc, 'span', { class: 'tr-tick', 'aria-hidden': 'true' }, done ? '✓' : ''),
      position ? miniBoard(doc, position, step.kind === 'openings' ? { lastMove: null } : undefined, step.kind === 'openings' ? side : undefined) : el(doc, 'span', { class: 'tr-sign', 'aria-hidden': 'true' }, step.kind === 'mistakes' ? '↺' : '✦'),
      el(doc, 'div', {}, el(doc, 'strong', {}, stepName(step, ar())), el(doc, 'p', {}, stepReason(step, ar())),
        el(doc, 'small', {}, done ? t('Done', 'تم') : step.count > 1 ? t(`${ltr(`${made}/${step.count}`)} done, about ${stepMinutes(step)} min`, `أنهيت ${ltr(`${made}/${step.count}`)}، نحو ${stepMinutes(step)} د`) : t(`About ${stepMinutes(step)} min`, `نحو ${stepMinutes(step)} د`))),
      go);
  }

  /** Where the player stands in each skill, and a goal near enough to reach. */
  function drawSkills(): void {
    const { openings, lines, endgames } = learned();
    const card = (name: string, value: string, share: number, goal: string, path: string): HTMLElement =>
      el(doc, 'li', {}, el(doc, 'a', { class: 'tr-skill', href: path }, el(doc, 'span', {}, name), el(doc, 'strong', {}, value),
        el(doc, 'span', { class: 'tr-meter', 'aria-hidden': 'true' }, el(doc, 'i', { style: `inline-size:${Math.round(Math.min(1, share) * 100)}%` })), el(doc, 'small', {}, goal)));
    const counted = (name: string, count: number, all: number, path: string): HTMLElement => {
      const goal = goalAfter(count, all);
      return card(name, ltr(`${count}/${all}`), count / goal, count >= all ? t('All of them. Impressive.', 'كلها. رائع.') : t(`Next goal: ${goal}`, `الهدف التالي: ${goal}`), path);
    };
    const signIn = t('Sign in to follow it', 'سجّل الدخول لتتابعه');
    const rating = puzzles?.rating ?? 0, floor = Math.floor(rating / RATING_STEP) * RATING_STEP;
    const kept = mistakes ? mistakes.learning + mistakes.memorised : 0;
    skills.replaceChildren(el(doc, 'h3', {}, t('Your skills', 'مهاراتك')), el(doc, 'ul', {},
      puzzles ? card(t('Tactics', 'التكتيك'), ltr(`${rating}${puzzles.provisional ? '?' : ''}`), (rating - floor) / RATING_STEP, t(`Next goal: ${floor + RATING_STEP}`, `الهدف التالي: ${floor + RATING_STEP}`), '/puzzles')
        : card(t('Tactics', 'التكتيك'), '–', 0, session() ? t('Not known just now', 'غير متاح الآن') : signIn, '/puzzles'),
      counted(t('Opening lines', 'خطوط الافتتاح'), openings, lines, '/openings'),
      counted(t('Endgames', 'النهايات'), endgames, ENDGAMES.length, '/endgames'),
      card(t('Mistakes put right', 'أخطاء أصلحتها'), mistakes ? ltr(`${mistakes.memorised}/${kept}`) : '–', kept ? mistakes!.memorised / kept : 0,
        !mistakes ? (session() ? t('Not known just now', 'غير متاح الآن') : signIn) : kept ? t(`${mistakes.due} due now`, `للمراجعة الآن: ${mistakes.due}`) : t('Review a game to collect them', 'راجع مباراة لتجمعها'), '/mistakes')));
  }

  const again = (): void => { if (!disposed) { known = false; draw(); void load(); } };
  /** A page left open over midnight has no plan any more, and needs the new day's. */
  const refresh = (): void => { if (known && !readTraining(win).today.steps.length) again(); else draw(); };
  draw();
  void restored.then(() => { if (!disposed && !run) void load(); }, () => { if (!disposed && !run) void load(); });
  win.addEventListener(TRAINED, refresh);
  doc.addEventListener('visibilitychange', refresh);
  const offLocale = i18n.onLocaleChange(draw);
  let owner = session()?.userId;
  return {
    onSessionChange(): void {
      if (owner === session()?.userId && run) return;
      owner = session()?.userId;
      if (run) again();
    },
    dispose(): void {
      disposed = true;
      win.removeEventListener(TRAINED, refresh);
      doc.removeEventListener('visibilitychange', refresh);
      offLocale();
      root.replaceChildren();
    },
  };
}
