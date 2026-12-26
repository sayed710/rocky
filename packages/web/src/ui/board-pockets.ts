/**
 * The two Crazyhouse pockets beside a board: what each player holds, ready to be dropped.
 *
 * The hosts are found by the board's id (`<id>-pocket-white`, `<id>-pocket-black`), like the board's
 * mark tools. They stay hidden while the position has no pockets. Every slot is always there, so a
 * piece keeps its place under the pointer whatever is taken or dropped.
 */
import type { Color } from '../core/board.js';
import type { BoardInteraction } from '../core/interaction.js';
import { parsePocket, type DropOrigin } from '../core/position.js';
import type { I18n } from '../i18n/manager.js';

const ROLES = ['q', 'r', 'b', 'n', 'p'] as const;

export interface BoardPockets {
  /** `hint` is the piece the player to move is being told to drop (`N@`). */
  render(fen: string, hint?: string): void;
  dispose(): void;
}

export function boardPockets(
  root: HTMLElement,
  i18n: I18n,
  interaction: BoardInteraction,
  on: { press(event: MouseEvent, origin: DropOrigin): void; grab(event: PointerEvent, origin: DropOrigin): void },
): BoardPockets | null {
  const doc = root.ownerDocument;
  const sides = (['white', 'black'] as const).flatMap((color) => {
    const host = root.id ? doc?.getElementById?.(`${root.id}-pocket-${color}`) : null;
    return host ? [buildSide(doc, host, color, on)] : [];
  });
  if (sides.length === 0) return null;

  return {
    render(fen, hint) {
      const turn = fen.split(' ')[1];
      const pocket = parsePocket(fen);
      const { selected, premove } = interaction.highlights();
      for (const { host, color, slots } of sides) {
        host.hidden = pocket === null;
        if (!pocket) continue;
        const side = color === 'white' ? 'w' : 'b';
        const usable = interaction.ownsPocket(color);
        host.setAttribute('aria-label', i18n.t(`board.pocket.${color}`));
        for (const { button, count, role, origin } of slots) {
          const held = pocket[side].filter((each) => each === role).length;
          button.disabled = held === 0 || !usable;
          button.dataset['held'] = String(held);
          button.classList.toggle('cb-premove', usable && premove.includes(origin));
          button.classList.toggle('pocket-hint', origin === hint && side === turn);
          button.setAttribute('aria-pressed', String(usable && selected === origin));
          button.setAttribute('aria-label', i18n.t('board.pocket.piece', { piece: i18n.t(`board.piece.${role}`), count: String(held) }));
          count.textContent = held > 1 ? String(held) : '';
        }
      }
    },
    dispose() {
      for (const { host } of sides) {
        host.hidden = true;
        host.replaceChildren();
      }
    },
  };
}

function buildSide(doc: Document, host: HTMLElement, color: Color, on: Parameters<typeof boardPockets>[3]) {
  const slots = ROLES.map((role) => {
    const origin = `${role.toUpperCase()}@` as DropOrigin;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'pocket-slot';
    button.dataset['drop'] = origin;
    const piece = doc.createElement('span');
    piece.className = `pocket-piece cb-p-${color === 'white' ? 'w' : 'b'}${role}`;
    const count = doc.createElement('span');
    count.className = 'pocket-count';
    button.append(piece, count);
    button.addEventListener('click', (event) => on.press(event, origin));
    button.addEventListener('pointerdown', (event) => on.grab(event, origin));
    return { button, count, role, origin };
  });
  host.replaceChildren(...slots.map(({ button }) => button));
  return { host, color, slots };
}
