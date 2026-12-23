/**
 * Captured pieces and the material lead, shown under each player's name.
 *
 * Both are read off the position alone, so they are right after a reload, a late join or a resync.
 * A promoted piece is counted as the pawn it was. The position cannot tell a promoted queen from the
 * original one, so a queen lost and then replaced by promotion reads as a lost pawn; the lead, which
 * counts what is on the board, stays exact.
 */
import { parsePlacement, type PieceColor, type PieceRole } from '../core/position.js';
import { createLtrElement } from '../i18n/bidi.js';
import type { I18n } from '../i18n/index.js';

type CapturableRole = Exclude<PieceRole, 'k'>;
const ROLES: readonly CapturableRole[] = ['p', 'n', 'b', 'r', 'q'];
const VALUES: Readonly<Record<CapturableRole, number>> = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const ARMY: Readonly<Record<CapturableRole, number>> = { p: 8, n: 2, b: 2, r: 2, q: 1 };

export interface Material {
  /** What each side has lost, by the colour of the lost pieces. */
  readonly lost: Readonly<Record<PieceColor, Readonly<Record<CapturableRole, number>>>>;
  /** White's points on the board minus Black's. */
  readonly lead: number;
}

/**
 * Null where the count would mislead: captured pieces come back in Crazyhouse, and Horde sets a wall
 * of pawns against an ordinary army.
 */
export function materialOf(fen: string, variant: string): Material | null {
  if (variant === 'crazyhouse' || variant === 'horde') return null;
  const army = variant === 'racingkings' ? { ...ARMY, p: 0 } : ARMY;
  const pieces = [...parsePlacement(fen).values()];
  const count = (color: PieceColor, role: PieceRole): number =>
    pieces.filter((piece) => piece.color === color && piece.role === role).length;
  const lostBy = (color: PieceColor): Record<CapturableRole, number> => {
    const missing = (role: CapturableRole): number => army[role] - count(color, role);
    const promoted = ROLES.reduce((sum, role) => sum + (role === 'p' ? 0 : Math.max(0, -missing(role))), 0);
    return {
      p: Math.max(0, missing('p') - promoted),
      n: Math.max(0, missing('n')), b: Math.max(0, missing('b')),
      r: Math.max(0, missing('r')), q: Math.max(0, missing('q')),
    };
  };
  return {
    lost: { w: lostBy('w'), b: lostBy('b') },
    lead: ROLES.reduce((sum, role) => sum + VALUES[role] * (count('w', role) - count('b', role)), 0),
  };
}

export interface MountedGameCaptured {
  setPosition(fen: string, variant: string): void;
  relocalize(): void;
}

export function mountGameCaptured({ doc, i18n }: { readonly doc: Document; readonly i18n: I18n }): MountedGameCaptured {
  let material: Material | null = null;

  const renderSide = (hostId: string, captured: PieceColor, lead: number): void => {
    const host = doc.getElementById(hostId);
    if (!host) return;
    const taken = ROLES.filter((role) => material !== null && material.lost[captured][role] > 0);
    const groups = taken.map((role) => {
      const group = doc.createElement('span');
      group.className = 'captured-group';
      for (let i = 0; i < material!.lost[captured][role]; i += 1) {
        const piece = doc.createElement('span');
        piece.className = `captured-piece cb-p-${captured}${role}`;
        group.append(piece);
      }
      return group;
    });
    host.replaceChildren(
      ...groups,
      ...(lead > 0 ? [createLtrElement(doc, 'span', `+${lead}`, 'captured-lead')] : []),
    );
    const names = taken.map((role) => `${i18n.t(`board.piece.${role}`)} ×${material!.lost[captured][role]}`).join(' · ');
    const label = [
      ...(names ? [i18n.t('game.captured.label', { pieces: names })] : []),
      ...(lead > 0 ? [i18n.t('game.captured.ahead', { points: String(lead) })] : []),
    ].join('. ');
    if (label) {
      host.setAttribute('role', 'img');
      host.setAttribute('aria-label', label);
    } else {
      host.removeAttribute('role');
      host.removeAttribute('aria-label');
    }
  };
  const render = (): void => {
    const lead = material?.lead ?? 0;
    renderSide('captured-white', 'b', lead);
    renderSide('captured-black', 'w', -lead);
  };
  render();

  return {
    setPosition(fen, variant) {
      material = materialOf(fen, variant);
      render();
    },
    relocalize: render,
  };
}
