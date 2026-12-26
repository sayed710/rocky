import type { I18nManager } from '../i18n/manager.js';
import { miniBoard } from './mini-board.js';
import { OPENING_GROUPS } from './opening-catalog.js';
import { lineKey, numbered, openingSteps, sharedMoves } from './opening-play.js';
import { mountPracticeList } from './practice-list.js';

/** Every opening there is to learn, shown where its lines part. */
export function mountOpeningList({ doc, root, i18n }: { readonly doc: Document; readonly root: HTMLElement; readonly i18n: I18nManager }) {
  return mountPracticeList({
    doc, root, i18n, practice: 'openings', route: 'opening',
    lead: [
      'Pick an opening. See each move and the idea behind the line, then play it from memory against the usual answers.',
      'اختر افتتاحًا. شاهد كل نقلة وفكرة الخط، ثم العبه من الذاكرة أمام الردود المعتادة.'],
    counted: ['Lines learned:', 'الخطوط التي تعلّمتها:'], solved: ['Learned', 'تعلّمته'], helped: ['Learned with help', 'تعلّمته بمساعدة'],
    groups: OPENING_GROUPS.map(({ name, openings }) => ({
      name, cards: openings.map((opening) => {
        const moves = sharedMoves(opening), first = `\u2066${numbered(moves)}\u2069`;
        return {
          id: opening.id, name: opening.name, detail: [first, first] as const,
          board: () => miniBoard(doc, openingSteps(moves).at(-1)!.fen, undefined, opening.side === 'b'),
          parts: opening.lines.map((line) => lineKey(opening, line)),
        };
      }),
    })),
  });
}
