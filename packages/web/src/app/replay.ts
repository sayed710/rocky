import { Position } from '@chess-platform/core';
import type { GameReviewMove } from '../api/models.js';
import type { MoveView } from '../net/ws-protocol.js';
export function playedPosition(move:GameReviewMove){
  try {
    const pos=Position.fromFen(move.fenBefore);
    const legal=pos.legalMoves().find(m=>pos.toUci(m)===move.move);
    return legal ? pos.play(legal).fen() : null;
  } catch { return null; }
}
/** A position of a finished game, with the move that led to it. */
export interface GamePosition { readonly fen: string; readonly uci: string | null }
/**
 * Every position of a standard game, from the start to its end. Empty unless the replay arrives at
 * exactly the position the server ended on, so a game from another start is never shown wrongly.
 */
export function gamePositions(moves: readonly MoveView[], finalFen: string): readonly GamePosition[] {
  try {
    let position = Position.initial();
    const positions: GamePosition[] = [{ fen: position.fen(), uci: null }];
    for (const { uci } of moves) {
      const legal = position.legalMoves().find((move) => position.toUci(move) === uci);
      if (!legal) return [];
      position = position.play(legal);
      positions.push({ fen: position.fen(), uci });
    }
    return positions.at(-1)!.fen === finalFen ? positions : [];
  } catch { return []; }
}
