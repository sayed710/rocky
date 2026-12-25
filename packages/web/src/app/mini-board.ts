import { parsePlacement } from '../core/position.js';
import { el } from './dom.js';

/** A small still board, seen by the side to move. */
export function miniBoard(doc: Document, fen: string): HTMLElement {
  const pieces = parsePlacement(fen), black = fen.split(' ')[1] === 'b';
  return el(doc, 'span', { class: 'home-position', dir: 'ltr', 'aria-hidden': 'true' }, ...Array.from({ length: 64 }, (_, i) => {
    const n = black ? 63 - i : i;
    const piece = pieces.get('abcdefgh'[n % 8]! + String(8 - Math.floor(n / 8)));
    return el(doc, 'span', { class: (n + Math.floor(n / 8)) % 2 ? 'home-square dark' : 'home-square' },
      ...(piece ? [el(doc, 'span', { class: `cb-piece cb-p-${piece.color}${piece.role}` })] : []));
  }));
}
