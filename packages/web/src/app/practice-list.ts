import type { I18nManager } from '../i18n/manager.js';
import { el } from './dom.js';
import { solvedIn, type Practice } from './practice-progress.js';

type Words = readonly [en: string, ar: string];
export interface PracticeCard {
  readonly id: string;
  readonly name: Words;
  readonly detail: Words;
  readonly board: () => HTMLElement;
  /** The names under which its parts are remembered. */
  readonly parts: readonly string[];
}
export interface PracticeListOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly i18n: I18nManager;
  readonly practice: Practice;
  /** The route name of one card's page. */
  readonly route: string;
  readonly lead: Words;
  readonly counted: Words;
  readonly solved: Words;
  readonly helped: Words;
  readonly groups: readonly { readonly name: Words; readonly cards: readonly PracticeCard[] }[];
}

/** Everything there is to practise of one kind, in groups, with what was solved in this browser ticked. */
export function mountPracticeList(options: PracticeListOptions) {
  const { doc, root, i18n, practice, route, groups } = options;
  const all = groups.flatMap(({ cards }) => cards);
  function draw(): void {
    const word = (words: Words): string => words[i18n.locale === 'ar' ? 1 : 0];
    const solved = solvedIn(doc.defaultView!, practice);
    const count = (cards: readonly PracticeCard[]): string => {
      const parts = cards.flatMap((card) => card.parts);
      return `\u2066${parts.filter((part) => solved.has(part)).length}/${parts.length}\u2069`;
    };
    const begun = all.some(({ parts }) => parts.some((part) => solved.has(part)));
    const next = all.find(({ parts }) => parts.some((part) => !solved.has(part))) ?? all[0]!;
    const link = (card: PracticeCard, cls: string, ...inside: (Node | string)[]): HTMLElement =>
      el(doc, 'a', { class: cls, href: `/${practice}/${card.id}`, 'data-route': route }, ...inside);
    const tick = (card: PracticeCard): HTMLElement[] => {
      const known = card.parts.map((part) => solved.get(part) ?? 0), how = Math.min(...known);
      if (!Math.max(...known)) return [];
      return [el(doc, 'span', { class: how === 2 ? 'endgame-tick is-clean' : 'endgame-tick' },
        ...(how ? [el(doc, 'span', { 'aria-hidden': 'true' }, '✓'), how === 2 ? word(options.solved) : word(options.helped)]
          : [`${word(options.counted)} ${count([card])}`]))];
    };
    root.replaceChildren(
      el(doc, 'p', { class: 'endgame-lead' }, word(options.lead)),
      el(doc, 'div', { class: 'endgame-start' },
        link(next, 'button primary', `${begun ? word(['Go on', 'أكمل']) : word(['Start', 'ابدأ'])}: ${word(next.name)}`),
        el(doc, 'span', { class: 'endgame-count' }, `${word(options.counted)} ${count(all)}`)),
      ...groups.map(({ name, cards }) => el(doc, 'section', { class: 'endgame-group' },
        el(doc, 'h3', {}, word(name), el(doc, 'span', { class: 'endgame-count' }, count(cards))),
        el(doc, 'ul', { class: 'endgame-cards' }, ...cards.map((card) => el(doc, 'li', {}, link(card, 'endgame-card',
          card.board(), el(doc, 'strong', {}, word(card.name)), el(doc, 'span', {}, word(card.detail)), ...tick(card))))))));
  }
  draw();
  const off = i18n.onLocaleChange(draw);
  return { dispose(): void { off(); root.replaceChildren(); } };
}
