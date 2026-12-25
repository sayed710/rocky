import { el } from './dom.js';

/** `score` runs from -1 (Black wins) to 1 (White wins). */
export interface Evaluation { readonly score: number; readonly text: string }

/** Who stands better, beside the board: the lighter the bar, the better for White. */
export function mountEvalBar(doc: Document, boardEl: HTMLElement, name: string): { set(value: Evaluation | null): void; dispose(): void } {
  let bar: HTMLElement | null = null;
  let number: HTMLElement;
  // Most games are never evaluated, so the bar is made when there is something to show.
  const make = (): HTMLElement => {
    number = el(doc, 'span', { class: 'eval-number', dir: 'ltr' });
    const made = el(doc, 'div', { class: 'eval-bar', role: 'img' }, el(doc, 'span', { class: 'eval-fill' }), number);
    boardEl.before?.(made);
    return made;
  };
  return {
    set(value) {
      if (!value) { if (bar) bar.hidden = true; return; }
      bar ??= make();
      bar.hidden = false;
      bar.style.setProperty('--white', `${50 + 50 * value.score}%`);
      bar.dataset['ahead'] = value.score < 0 ? 'black' : 'white';
      // The side of the bar already says who is ahead, so the number needs no sign.
      number!.textContent = /^[+−-]?\d+\.\d+$/.test(value.text) ? Math.abs(Number(value.text.replace('−', '-'))).toFixed(1) : value.text.replace(/^[−-]/, '');
      bar.setAttribute('aria-label', `${name} \u2066${value.text}\u2069`);
    },
    dispose() { bar?.remove?.(); },
  };
}
