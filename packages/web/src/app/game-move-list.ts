/**
 * The game's moves in SAN, exactly as the server's ledger records them. Read-only: the ledger carries
 * no position per move, so stepping back through the game stays with Game Review.
 */
import type { MoveView } from '../net/ws-protocol.js';

export interface MountedGameMoveList {
  setMoves(moves: readonly MoveView[]): void;
}

export function mountGameMoveList(doc: Document): MountedGameMoveList {
  const section = doc.getElementById('game-moves');
  const list = doc.getElementById('game-move-list');

  const cell = (text: string, className: string): HTMLElement => {
    const el = doc.createElement('span');
    el.className = className;
    el.textContent = text;
    return el;
  };

  const setMoves = (moves: readonly MoveView[]): void => {
    if (!section || !list) return;
    section.hidden = moves.length === 0;
    const rows = new Map<number, HTMLElement>();
    for (const move of moves) {
      const number = Math.ceil(move.ply / 2);
      const isWhite = move.ply % 2 === 1;
      let row = rows.get(number);
      if (!row) {
        row = doc.createElement('li');
        row.append(cell(`${number}.`, 'move-number'));
        if (!isWhite) row.append(cell('…', 'move-san'));
        rows.set(number, row);
      }
      const san = cell(move.san, 'move-san');
      if (move === moves.at(-1)) san.setAttribute('aria-current', 'true');
      row.append(san);
    }
    list.replaceChildren(...rows.values());
    list.scrollTop = list.scrollHeight;
  };
  setMoves([]);
  return { setMoves };
}
