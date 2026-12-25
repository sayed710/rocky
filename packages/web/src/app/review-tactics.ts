import {
  Position, applyMove, colorOf, generatePseudoLegal, isSquareAttacked, opposite, rankOf,
  squareFromName, squareName, typeOf,
} from '@chess-platform/core';
import type { Color, Move, PieceType, PositionState, Variant } from '@chess-platform/core';

export type Motif = 'mate' | 'fork' | 'pin' | 'skewer' | 'discovered' | 'hanging' | 'trade_up' | 'promotion' | 'back_rank' | 'check';
export interface LineStep {
  readonly uci: string;
  readonly san: string;
  /** Position after the move. */
  readonly fen: string;
  /** Played by the side that starts the line. */
  readonly byMover: boolean;
}
export interface LineIdea {
  readonly motif: Motif;
  /** Index in `lineSteps` where the idea appears. */
  readonly step: number;
  readonly targets: readonly string[];
  /** Net material in pawns for the starter once the shown line has settled, >= 0. */
  readonly gain: number;
  /** What the sentence names: the acting piece, then one piece per target
   * (discovered: the piece that steps aside, the piece behind it, the target). */
  readonly pieces?: readonly PieceType[];
  /** Hanging only: nothing protected the captured piece. */
  readonly free?: boolean;
}

interface Ply { readonly uci: string; readonly before: Position; readonly move: Move; readonly after: Position }
type Found = Omit<LineIdea, 'step' | 'gain'>;

const SHOWN = 6;
const VALUE: Record<PieceType, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const SLIDERS = 'brq';

function walk(fen: string, line: readonly string[], max: number, variant: Variant = 'standard'): Ply[] {
  const plies: Ply[] = [];
  try {
    let before = Position.fromFen(fen, variant);
    for (const uci of line.slice(0, Math.max(0, max))) {
      const from = before;
      const move = from.legalMoves().find(m => from.toUci(m) === uci);
      if (!move) break;
      const after = from.play(move);
      plies.push({ uci, before, move, after });
      before = after;
    }
  } catch { /* An unreadable position has no line to show. */ }
  return plies;
}

/** Legal prefix of an engine line; stops at the first illegal/unknown move. Never throws. */
export function lineSteps(fen: string, line: readonly string[], max = SHOWN, variant: Variant = 'standard'): LineStep[] {
  return walk(fen, line, max, variant).map(({ uci, before, move, after }, i) =>
    ({ uci, san: before.toSan(move), fen: after.fen(), byMover: i % 2 === 0 }));
}

const kindAt = (state: PositionState, sq: number): PieceType | null => {
  const piece = state.board[sq];
  return piece ? typeOf(piece) : null;
};
const worth = (state: PositionState, sq: number) => VALUE[kindAt(state, sq) ?? 'k'];
/** Like `worth`, but nothing outranks the king. */
const rank = (state: PositionState, sq: number) => kindAt(state, sq) === 'k' ? Infinity : worth(state, sq);

function material(state: PositionState, side: Color): number {
  return state.board.reduce((sum, p) => p ? sum + (colorOf(p) === side ? 1 : -1) * VALUE[typeOf(p)] : sum, 0);
}

/** What the side to move wins by trading on one square, cheapest piece first. */
function winsOn(pos: Position, sq: number): number {
  const takes = pos.legalMoves().filter(m => m.to === sq && m.captured);
  const cheapest = Math.min(...takes.map(m => VALUE[typeOf(m.piece)]));
  return Math.max(0, ...takes.filter(m => VALUE[typeOf(m.piece)] === cheapest).map(m =>
    VALUE[typeOf(m.captured!)] + (m.promotion ? VALUE[m.promotion] - 1 : 0) - winsOn(pos.play(m), sq)));
}

/** Net gain, less whatever the opponent can still take back when the line stops after our own move. */
function settledGain(plies: readonly Ply[], side: Color): number {
  const end = plies.at(-1)!.after;
  const loose = end.turn === side ? [] : [...new Set(end.legalMoves().filter(m => m.captured).map(m => m.to))];
  const pending = Math.max(0, ...loose.map(sq => winsOn(end, sq)));
  return material(end.snapshot(), side) - material(plies[0]!.before.snapshot(), side) - pending;
}

/** Capture moves of the piece on `sq`, whoever is to move; the enemy king counts as a target. */
function hits(state: PositionState, sq: number): Move[] {
  const piece = state.board[sq];
  if (!piece) return [];
  return generatePseudoLegal({ ...state, turn: colorOf(piece), epSquare: -1 })
    .filter(m => m.from === sq && m.captured && (!m.promotion || m.promotion === 'q'));
}

/** Worth attacking: the king, a pricier piece, or one nothing protects. */
function isTarget(state: PositionState, m: Move): boolean {
  const kind = typeOf(m.captured!);
  if (kind === 'k' || VALUE[kind] > VALUE[typeOf(m.piece)]) return true;
  const by = colorOf(m.piece);
  return !isSquareAttacked(applyMove({ ...state, turn: by }, m), m.to, opposite(by));
}

/** Enemy pieces standing directly behind the ones a slider hits, as [front, behind]. */
function lined(state: PositionState, sq: number): [number, number][] {
  if (!SLIDERS.includes(kindAt(state, sq) ?? '-')) return [];
  const direct = hits(state, sq).map(m => m.to);
  return direct.flatMap(front => {
    const board = state.board.map((p, i) => i === front ? null : p);
    return hits({ ...state, board }, sq).filter(m => !direct.includes(m.to))
      .map((m): [number, number] => [front, m.to]);
  });
}

/** Index of the first later move by the piece standing on `from`, if it captures on one of `squares`
 * something that has stood there since ply `i`. -1 otherwise. */
function cashesIn(plies: readonly Ply[], i: number, from: number, squares: readonly number[]): number {
  const at = plies.findIndex((p, j) => j > i && p.move.from === from);
  if (at < 0) return -1;
  const { to } = plies[at]!.move;
  const untouched = !plies.slice(i + 1, at).some(p => p.move.to === to || p.move.to === from);
  return untouched && squares.includes(to) ? at : -1;
}

const idea = (state: PositionState, motif: Motif, actors: readonly PieceType[], squares: readonly number[]): Found =>
  ({ motif, targets: squares.map(squareName), pieces: [...actors, ...squares.map(sq => kindAt(state, sq)!)] });

function promotion({ move }: Ply): Found | null {
  return move.promotion ? { motif: 'promotion', targets: [squareName(move.to)], pieces: [move.promotion] } : null;
}

function fork(plies: readonly Ply[], i: number): Found | null {
  const { before, move, after } = plies[i]!;
  const state = after.snapshot();
  const good = hits(state, move.to).filter(m => isTarget(state, m)).map(m => m.to);
  const at = cashesIn(plies, i, move.to, good);
  if (at < 0) return null;
  const won = plies[at]!.move.to;
  // Loose pawns are everywhere: one counts only when it is the very thing the line wins.
  const squares = good.filter(sq => sq === won || kindAt(state, sq) !== 'p')
    .sort((a, b) => rank(state, b) - rank(state, a));
  const old = hits(before.snapshot(), move.from).map(m => m.to);
  if (squares.length < 2 || squares.every(sq => old.includes(sq))) return null;
  return idea(state, 'fork', [kindAt(state, move.to)!], squares);
}

function pinOrSkewer(plies: readonly Ply[], i: number): Found | null {
  const { before, move, after } = plies[i]!;
  const state = after.snapshot();
  const old = lined(before.snapshot(), move.from).map(String);
  for (const pair of lined(state, move.to)) {
    const [front, behind] = pair;
    if (old.includes(String(pair)) || kindAt(state, front) === 'p') continue;
    const pinned = rank(state, behind) > rank(state, front);
    const frontMove = plies.findIndex((p, j) => j > i && (p.move.from === front || p.move.to === front));
    const stepped = frontMove > 0 && plies[frontMove]!.move.from === front;
    // The proof: the front piece steps away and the one behind falls, or a pinned piece is taken where it stands.
    const wonBehind = stepped && cashesIn(plies, i, move.to, [behind]) > frontMove;
    const wonFront = pinned && frontMove > 0 && !stepped && frontMove % 2 === 0;
    if (wonBehind || wonFront) return idea(state, pinned ? 'pin' : 'skewer', [kindAt(state, move.to)!], pair);
  }
  return null;
}

function discovered(plies: readonly Ply[], i: number): Found | null {
  const { before, move, after } = plies[i]!;
  if (move.castleRook !== undefined) return null;
  const was = before.snapshot(), now = after.snapshot();
  const side = colorOf(move.piece);
  for (let sq = 0; sq < 128; sq++) {
    const piece = now.board[sq];
    if (!piece || sq === move.to || colorOf(piece) !== side || !SLIDERS.includes(typeOf(piece))) continue;
    const old = hits(was, sq).map(m => m.to);
    const opened = hits(now, sq).filter(m => !old.includes(m.to) && isTarget(now, m)).map(m => m.to);
    const won = opened.find(to => cashesIn(plies, i, sq, [to]) > 0);
    const checked = opened.find(to => kindAt(now, to) === 'k');
    // A discovered check pays through the piece that stepped aside: it takes something next.
    const next = plies[i + 2]?.move;
    const target = won ?? (next?.captured && next.from === move.to ? checked : undefined);
    if (target !== undefined) return idea(now, 'discovered', [typeOf(move.piece), typeOf(piece)], [target]);
  }
  return null;
}

function hanging({ before, move, after }: Ply): Found | null {
  const was = before.snapshot();
  if (!kindAt(was, move.to)) return null; // quiet move or en passant
  const free = !isSquareAttacked(after.snapshot(), move.to, after.turn);
  if (!free && (typeOf(move.piece) === 'k' || worth(was, move.to) <= worth(was, move.from))) return null;
  return { ...idea(was, 'hanging', [typeOf(move.piece)], [move.to]), free };
}

/** A tactic made by the starter's move at ply `i`, most instructive first. */
function tactic(plies: readonly Ply[], i: number): Found | null {
  const ply = plies[i]!;
  const promoted = promotion(ply);
  if (promoted) return promoted;
  const open = discovered(plies, i);
  if (open) return open;
  if (winsOn(ply.after, ply.move.to) > 0) return null; // the attacker itself just gets taken
  return fork(plies, i) ?? pinOrSkewer(plies, i);
}

function mating(ply: Ply): Found {
  const state = ply.after.snapshot(), { to } = ply.move;
  const king = state.board.findIndex(p => p && typeOf(p) === 'k' && colorOf(p) === state.turn);
  const kind = kindAt(state, to)!;
  const forward = state.turn === 'w' ? 16 : -16;
  const home = rankOf(king) === (state.turn === 'w' ? 0 : 7);
  const shut = [-1, 0, 1].map(file => king + forward + file).filter(sq => (sq & 0x88) === 0)
    .every(sq => state.board[sq] === (state.turn === 'w' ? 'P' : 'p'));
  const along = 'rq'.includes(kind) && rankOf(to) === rankOf(king) && hits(state, to).some(m => m.to === king);
  return idea(state, home && shut && along ? 'back_rank' : 'mate', [kind], [king]);
}

function tradeUp(plies: readonly Ply[], gain: number): LineIdea | null {
  const step = plies.findIndex((p, i) => i % 2 === 0 && p.move.captured);
  const exchanged = step >= 0 && plies.some((p, i) => i % 2 === 1 && p.move.captured);
  return exchanged && gain >= 2 ? { motif: 'trade_up', step, targets: [squareName(plies[step]!.move.to)], gain } : null;
}

/** The idea of the line for the side to move in `fen`, judged from the position itself. */
export function lineMotif(fen: string, line: readonly string[]): LineIdea | null {
  const plies = walk(fen, line, SHOWN);
  const last = plies.at(-1);
  if (!last) return null;
  const side = plies[0]!.before.turn;
  const end = last.after.status();
  if (end.over && end.reason === 'checkmate') {
    if (end.winner !== side) return null;
    return { ...mating(last), step: plies.length - 1, gain: Math.max(0, settledGain(plies, side)) };
  }
  const gain = settledGain(plies, side);
  if (gain < 1) return null;
  const loose = hanging(plies[0]!);
  // A first capture that is most of the profit is the point; otherwise look for what comes with it.
  if (loose && worth(plies[0]!.before.snapshot(), plies[0]!.move.to) * 2 >= gain) return { ...loose, step: 0, gain };
  for (let step = 0; step < plies.length; step += 2) {
    const found = tactic(plies, step);
    if (found) return { ...found, step, gain };
  }
  return loose ? { ...loose, step: 0, gain } : tradeUp(plies, gain);
}

const NAMES: Record<PieceType, readonly [en: string, ar: string]> = {
  p: ['pawn', 'البيدق'], n: ['knight', 'الحصان'], b: ['bishop', 'الفيل'],
  r: ['rook', 'الرخ'], q: ['queen', 'الوزير'], k: ['king', 'الملك'],
};
const isolate = (text: string) => '\u2066' + text + '\u2069';

/** One plain sentence. English or Egyptian Arabic. No jargon beyond common chess words. */
export function motifSentence(m: ReturnType<typeof lineMotif>, ar: boolean): string | null {
  if (!m) return null;
  const t = (en: string, arabic: string) => ar ? arabic : en;
  if (m.motif === 'mate') return m.step === 0 ? t('This move is checkmate.', 'هذه النقلة كش مات.') :
    t('The line ends in checkmate.', 'تنتهي هذه المتابعة بكش مات.');
  if (m.motif === 'check') return t('The move gives check.', 'هذه النقلة تعطي كشًا.');
  if (m.motif === 'trade_up') return t('After the exchanges, this side has won material worth about ' + m.gain + ' pawns.',
    'بعد التبديلات، يخرج من بدأ المتابعة متفوقًا في القطع بفارق ' + isolate('+' + m.gain) + '.');
  const { pieces, targets } = m;
  if (!pieces?.length || !targets.length) return null;
  const name = (i: number) => NAMES[pieces[i] ?? 'p'][ar ? 1 : 0];
  /** "the rook on a8": target `i` is described by piece `piece`. */
  const spot = (i: number, piece = i + 1) =>
    t('the ' + name(piece) + ' on ', name(piece) + ' على ') + isolate(targets[i] ?? '');
  const actor = name(0);
  switch (m.motif) {
    case 'back_rank': return t('The ' + actor + ' gives checkmate on the back rank: the king is shut in by its own pawns.',
      actor + ' يعطي كش مات على الصف الأخير، والملك محبوس خلف بيادقه.');
    case 'promotion': return t('The pawn reaches ' + isolate(targets[0]!) + ' and becomes a ' + actor + '.',
      'يصل البيدق إلى ' + isolate(targets[0]!) + ' ويترقّى ل' + actor.slice(2) + '.');
    case 'fork': {
      const all = targets.map((_, i) => spot(i));
      return t('The ' + actor + ' attacks ' + all.slice(0, -1).join(', ') + ' and ' + all.at(-1) + ' at once.',
        'شوكة: ' + actor + ' يهاجم ' + all.join(' و') + ' في الوقت نفسه.');
    }
    case 'pin': return t('The ' + actor + ' pins ' + spot(0) + ', because ' + spot(1) + ' stands right behind it.',
      'تثبيت: ' + actor + ' مثبّت ' + spot(0) + '، لأن خلفه ' + spot(1) + '.');
    case 'skewer': return t('The ' + actor + ' attacks ' + spot(0) + ', and when it moves away, ' + spot(1) + ' falls.',
      'سيخ: ' + actor + ' يهاجم ' + spot(0) + '، وعندما يبتعد يؤخذ ' + spot(1) + '.');
    case 'discovered': return t('Moving the ' + actor + ' opens the line from the ' + name(1) + ' to ' + spot(0, 2) + '.',
      'هجوم بالكشف: ' + actor + ' يتحرك ويفتح خط ' + name(1) + ' نحو ' + spot(0, 2) + '.');
    case 'hanging': return m.free === false ?
      t('The ' + actor + ' takes ' + spot(0) + ', which is worth more.', actor + ' يأخذ ' + spot(0) + '، وهو أغلى منه.') :
      t('The ' + actor + ' takes ' + spot(0) + ', which nothing protects.', 'قطعة بلا حماية: ' + actor + ' يأخذ ' + spot(0) + '.');
  }
}
