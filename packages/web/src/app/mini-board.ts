import { parsePlacement } from '../core/position.js';
import { el } from './dom.js';

/** A small still board, seen by the side to move unless it is a game to watch or `black` says who. */
export function miniBoard(doc: Document, fen: string, watched?: { readonly lastMove: string | null },
  black = !watched && fen.split(' ')[1] === 'b'): HTMLElement {
  const pieces = parsePlacement(fen);
  const last = [watched?.lastMove?.slice(0, 2), watched?.lastMove?.slice(2, 4)];
  return el(doc, 'span', { class: 'home-position', dir: 'ltr', 'aria-hidden': 'true' }, ...Array.from({ length: 64 }, (_, i) => {
    const n = black ? 63 - i : i;
    const square = 'abcdefgh'[n % 8]! + String(8 - Math.floor(n / 8)), piece = pieces.get(square);
    return el(doc, 'span', { class: `home-square${(n + Math.floor(n / 8)) % 2 ? ' dark' : ''}${last.includes(square) ? ' cb-last' : ''}` },
      ...(piece ? [el(doc, 'span', { class: `cb-piece cb-p-${piece.color}${piece.role}` })] : []));
  }));
}
