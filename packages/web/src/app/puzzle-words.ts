import { el } from './dom.js';
import { themeGroups } from './puzzle-library.js';
import { sideToMove, type PuzzleSolver } from './puzzle-solver.js';

const ltr = (text: string): string => `\u2066${text}\u2069`;

/** What a player is told while a puzzle is open. */
export function solverWords({ puzzle, phase, revealing, wrong, hinted, at, from }: PuzzleSolver, ar: boolean): string {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  if (phase === 'watching') return revealing ? t('Watch the solution.', 'تابع الحل.') : t('Right. Keep going.', 'صحيح. أكمل.');
  if (wrong) return t(`${ltr(wrong)} is not the move. Try again.`, `${ltr(wrong)} ليست النقلة الصحيحة. حاول مرة أخرى.`);
  if (hinted) return t(`Move the piece on ${ltr(from)}.`, `حرّك القطعة الموجودة على ${ltr(from)}.`);
  if (at) return t('Right. What comes next?', 'صحيح. ما النقلة التالية؟');
  return sideToMove(puzzle!.fen) === 'white' ? t('Find the best move for White.', 'ابحث عن أفضل نقلة للأبيض.') : t('Find the best move for Black.', 'ابحث عن أفضل نقلة للأسود.');
}

/** The moves of the solution, each a button that puts its position on the board. */
export function solutionChips(doc: Document, line: HTMLElement, solver: PuzzleSolver): void {
  line.replaceChildren(...solver.steps.map((made, i) => {
    const chip = el(doc, 'button', { type: 'button' }, made.san);
    chip.addEventListener('click', () => { solver.show(i + 1); line.querySelectorAll('button')[i]?.focus({ preventScroll: true }); });
    if (!solver.otherMate && i === solver.at - 1) chip.setAttribute('aria-current', 'step');
    return chip;
  }));
}

/** Every theme to choose from, group by group. */
export const themeOptions = (doc: Document, ar: boolean, t = (en: string, arabic: string): string => (ar ? arabic : en)): HTMLElement[] => [
  el(doc, 'option', { value: '' }, t('All themes', 'كل المواضيع')),
  ...themeGroups.map(({ name, themes }) => el(doc, 'optgroup', { label: name[ar ? 0 : 1] }, ...themes.map(([key, arabic, en]) => el(doc, 'option', { value: key }, ar ? arabic : en)))),
];
