import type { I18nManager } from '../i18n/manager.js';
import { el } from './dom.js';
import type { Route } from './router.js';
import { daysInARow, doneOf, isDone, nextStep, readTraining, TRAINED, type Exercise, type TrainingDay } from './training-day.js';
import { daysWord, stepName, stepPath } from './training-words.js';

/** What each page of practice counts for. */
const PAGES: Partial<Record<Route['name'], Exercise>> = { puzzles: 'puzzles', 'puzzle-run': 'puzzles', mistakes: 'mistakes', opening: 'openings', endgame: 'endgames', insights: 'slips' };

const partsOf = (doc: Document, today: TrainingDay): HTMLElement =>
  el(doc, 'span', { class: 'tr-parts', 'aria-hidden': 'true' }, ...today.steps.map((step) => el(doc, 'i', { class: isDone(today, step) ? 'is-done' : '' })));

/** The way in from the front page: how far today is, and the days in a row. */
export function trainingLink(doc: Document, win: Window, ar: boolean): HTMLElement {
  const training = readTraining(win), { today } = training, inARow = daysInARow(training), next = nextStep(today);
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const about = !today.steps.length ? t('A short plan made of what you need', 'خطة قصيرة مبنية على ما تحتاجه أنت')
    : next ? t(`Next: ${stepName(next, ar)}`, `التالي: ${stepName(next, ar)}`) : t('Finished for today', 'اكتمل لليوم');
  return el(doc, 'a', { class: 'tr-home', href: '/training', 'data-route': 'training' }, el(doc, 'strong', {}, t('Today’s training', 'تدريب اليوم')), partsOf(doc, today), el(doc, 'span', {}, about),
    ...(inARow ? [el(doc, 'b', {}, t(`${daysWord(inARow, false)} in a row`, `${daysWord(inARow, true)} على التوالي`))] : []));
}

/** Above a page of practice: how far today's plan is, and what comes next once this page's part is done. */
export function mountTrainingBar(doc: Document, main: HTMLElement, i18n: I18nManager, route: Route): () => void {
  const win = doc.defaultView, kind = PAGES[route.name];
  if (!win || !kind || !readTraining(win).today.steps.length) return () => {};
  if (kind === 'slips' && !win.location.search) return () => {};
  const bar = el(doc, 'aside', { class: 'tr-bar' });
  let parts = el(doc, 'span');
  const words = el(doc, 'span', { class: 'tr-words', role: 'status' });
  const onward = el(doc, 'a', { class: 'button' });
  const draw = (): void => {
    const ar = i18n.locale === 'ar', t = (en: string, arabic: string): string => (ar ? arabic : en);
    const training = readTraining(win), { today } = training;
    bar.hidden = !today.steps.length;
    bar.setAttribute('aria-label', t('Today’s training', 'تدريب اليوم'));
    const shown = partsOf(doc, today);
    parts.replaceWith(shown);
    parts = shown;
    const here = today.steps.find((step) => step.kind === kind), next = nextStep(today), path = next && stepPath(next);
    const open = here && !isDone(today, here);
    const text = open ? `${stepName(here, ar)}: \u2066${doneOf(today, here)}/${here.count}\u2069`
      : next ? t(`Next: ${stepName(next, ar)}`, `التالي: ${stepName(next, ar)}`)
      : t(`Training done: ${daysWord(daysInARow(training), ar)} in a row`, `أنهيت تدريب اليوم: ${daysWord(daysInARow(training), ar)} على التوالي`);
    if (words.textContent !== text) words.textContent = text;
    const forward = !open && path;
    onward.textContent = forward ? t('Go on', 'أكمل') : t('The plan', 'الخطة');
    onward.className = open ? 'button' : 'button primary';
    onward.setAttribute('href', forward || '/training');
  };
  bar.append(parts, words, onward);
  main.before(bar);
  draw();
  win.addEventListener(TRAINED, draw);
  const off = i18n.onLocaleChange(draw);
  return () => { win.removeEventListener(TRAINED, draw); off(); bar.remove(); };
}
