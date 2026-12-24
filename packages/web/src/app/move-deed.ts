import { Position, isSquareAttacked, opposite, squareFromName, typeOf } from '@chess-platform/core';
import type { PieceType } from '@chess-platform/core';
import type { GameReviewMove } from '../api/models.js';

const NAMES: Record<PieceType, readonly [en: string, ar: string, arTheir: string]> = {
  p: ['pawn', 'بيدق', 'البيدق'], n: ['knight', 'حصان', 'الحصان'], b: ['bishop', 'فيل', 'الفيل'],
  r: ['rook', 'طابية', 'الطابية'], q: ['queen', 'وزير', 'الوزير'], k: ['king', 'ملك', 'الملك'],
};
const VALUE: Record<PieceType, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const OPENING_PLIES = 24;

/** What the move does on the board, in one short sentence. Only facts the position proves; '' when none stands out. */
export function moveDeed(move: GameReviewMove, previous: GameReviewMove | undefined, ar: boolean): string {
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  try {
    const position = Position.fromFen(move.fenBefore);
    const legal = position.legalMoves().find((m) => position.toUci(m) === move.move);
    if (!legal) return '';
    const square = move.move.slice(2, 4), to = squareFromName(square), from = squareFromName(move.move.slice(0, 2));
    const before = position.snapshot(), next = position.play(legal), after = next.snapshot();
    const foe = opposite(position.turn);
    const mover = before.board[from], taken = before.board[to];
    if (!mover) return '';
    const piece = typeOf(mover), [name, , the] = NAMES[piece];
    const at = `\u2066${square}\u2069`;

    if (move.san.startsWith('O-O')) return t('Castles, tucking the king away and bringing out a rook.', 'بيّت: الملك استخبى والطابية دخلت اللعب.');
    if (taken) {
      const victim = typeOf(taken), [prey, arPrey] = NAMES[victim];
      if (previous?.san.includes('x') && previous.move.slice(2, 4) === square) return t(`Takes back on ${at}.`, `رجّع القطعة اللي اتاخدت على ${at}.`);
      if (!isSquareAttacked(after, to, foe)) return t(`Takes a ${prey} that nothing defends.`, `أخد ${arPrey} محدش بيحميه.`);
      if (VALUE[victim] > VALUE[piece] && piece !== 'k') return t(`Takes a ${prey} with a ${name}.`, `أخد ${arPrey} بـ${NAMES[piece][1]}.`);
      return t(`Takes the ${prey} on ${at}.`, `أخد ${NAMES[victim][2]} اللي على ${at}.`);
    }
    if (next.isCheck()) return t('Gives check.', 'كش ملك.');
    if (piece !== 'p' && piece !== 'k' && isSquareAttacked(before, from, foe) && !isSquareAttacked(after, to, foe)) {
      return t(`Moves the attacked ${name} to safety.`, `${the} كان متهدد وراح لمربع آمن.`);
    }
    if (move.ply > OPENING_PLIES) return '';
    const homeRank = position.turn === 'w' ? '1' : '8';
    if ((piece === 'n' || piece === 'b') && move.move[1] === homeRank) return t(`Brings the ${name} into the game.`, `${the} دخل اللعب.`);
    if (piece === 'p' && /^[de][45]$/.test(square)) return t('Claims space in the centre.', 'أخد مساحة في نص الرقعة.');
    return '';
  } catch { return ''; }
}
