import type { I18nManager } from '../i18n/manager.js';
import { ENDGAME_GROUPS, type Endgame } from './endgame-catalog.js';
import { miniBoard } from './mini-board.js';
import { mountPracticeList } from './practice-list.js';

/** What is asked of the player, who always moves first. */
export function goalText({ goal, fen }: Endgame, ar: boolean): string {
  const white = fen.split(' ')[1] === 'w';
  if (ar) return `${white ? 'الأبيض' : 'الأسود'} يلعب و${{ mate: 'ينهيها بالمات', win: 'يفوز', draw: 'يتعادل' }[goal]}`;
  return `${white ? 'White' : 'Black'} to move and ${{ mate: 'mate', win: 'win', draw: 'draw' }[goal]}`;
}

/** Every endgame there is to practise. */
export function mountEndgameList({ doc, root, i18n }: { readonly doc: Document; readonly root: HTMLElement; readonly i18n: I18nManager }) {
  return mountPracticeList({
    doc, root, i18n, practice: 'endgames', route: 'endgame',
    lead: [
      'Play them out on the board. Every answer comes from the endgame tablebase, so the defence is perfect and so is the verdict on your moves.',
      'العبها على الرقعة حتى النهاية. الردود من قاعدة بيانات النهايات، فالدفاع مثالي والحكم على نقلاتك دقيق.'],
    counted: ['Solved', 'حللت'], solved: ['Solved', 'محلولة'], helped: ['Solved with help', 'محلولة بمساعدة'],
    groups: ENDGAME_GROUPS.map(({ name, endgames }) => ({
      name, cards: endgames.map((endgame) => ({
        id: endgame.id, name: endgame.name, detail: [goalText(endgame, false), goalText(endgame, true)] as const,
        board: () => miniBoard(doc, endgame.fen), parts: [endgame.id],
      })),
    })),
  });
}
