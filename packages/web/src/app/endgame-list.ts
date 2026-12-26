import type { I18nManager } from '../i18n/manager.js';
import { el } from './dom.js';
import { ENDGAME_GROUPS, ENDGAMES, type Endgame } from './endgame-catalog.js';
import { solvedEndgames } from './endgame-progress.js';
import { miniBoard } from './mini-board.js';

/** What is asked of the player, who always moves first. */
export function goalText({ goal, fen }: Endgame, ar: boolean): string {
  const white = fen.split(' ')[1] === 'w';
  if (ar) return `${white ? 'الأبيض' : 'الأسود'} يلعب و${{ mate: 'ينهيها بالمات', win: 'يفوز', draw: 'يتعادل' }[goal]}`;
  return `${white ? 'White' : 'Black'} to move and ${{ mate: 'mate', win: 'win', draw: 'draw' }[goal]}`;
}

/** Every endgame there is to practise, in groups, with those solved in this browser ticked. */
export function mountEndgameList({ doc, root, i18n }: { readonly doc: Document; readonly root: HTMLElement; readonly i18n: I18nManager }) {
  function draw(): void {
    const ar = i18n.locale === 'ar', word = (words: readonly [string, string]): string => words[ar ? 1 : 0];
    const solved = solvedEndgames(doc.defaultView!);
    const count = (all: readonly Endgame[]): string => `\u2066${all.filter(({ id }) => solved.has(id)).length}/${all.length}\u2069`;
    const next = ENDGAMES.find(({ id }) => !solved.has(id)) ?? ENDGAMES[0]!;
    root.replaceChildren(
      el(doc, 'p', { class: 'endgame-lead' }, word([
        'Play them out on the board. Every answer comes from the endgame tablebase, so the defence is perfect and so is the verdict on your moves.',
        'العبها على الرقعة حتى النهاية. الردود من قاعدة بيانات النهايات، فالدفاع مثالي والحكم على نقلاتك دقيق.'])),
      el(doc, 'div', { class: 'endgame-start' },
        el(doc, 'a', { class: 'button primary', href: `/endgames/${next.id}`, 'data-route': 'endgame' }, `${solved.size ? word(['Go on', 'أكمل']) : word(['Start', 'ابدأ'])}: ${word(next.name)}`),
        el(doc, 'span', { class: 'endgame-count' }, `${word(['Solved', 'حللت'])} ${count(ENDGAMES)}`)),
      ...ENDGAME_GROUPS.map(({ name, endgames }) => el(doc, 'section', { class: 'endgame-group' },
        el(doc, 'h3', {}, word(name), el(doc, 'span', { class: 'endgame-count' }, count(endgames))),
        el(doc, 'ul', { class: 'endgame-cards' }, ...endgames.map((endgame) => {
          const how = solved.get(endgame.id);
          return el(doc, 'li', {}, el(doc, 'a', { class: 'endgame-card', href: `/endgames/${endgame.id}`, 'data-route': 'endgame' },
            miniBoard(doc, endgame.fen),
            el(doc, 'strong', {}, word(endgame.name)),
            el(doc, 'span', {}, goalText(endgame, ar)),
            ...(how ? [el(doc, 'span', { class: how === 2 ? 'endgame-tick is-clean' : 'endgame-tick' },
              el(doc, 'span', { 'aria-hidden': 'true' }, '✓'), how === 2 ? word(['Solved', 'محلولة']) : word(['Solved with help', 'محلولة بمساعدة']))] : [])));
        })))));
  }
  draw();
  const off = i18n.onLocaleChange(draw);
  return { dispose(): void { off(); root.replaceChildren(); } };
}
