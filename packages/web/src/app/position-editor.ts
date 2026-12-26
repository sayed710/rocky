import { Position, type Variant } from '@chess-platform/core';
import { el } from './dom.js';
import { positionFrom } from './move-tree.js';
import { openDialog } from './review-dialogs.js';

const PIECES = ['K', 'Q', 'R', 'B', 'N', 'P'] as const;
const RANKS = [8, 7, 6, 5, 4, 3, 2, 1] as const;
const CASTLES = [['K', 'e1', 'h1'], ['Q', 'e1', 'a1'], ['k', 'e8', 'h8'], ['q', 'e8', 'a8']] as const;

/** A piece letter on each square, with the FEN's `~` after a Crazyhouse piece that was a pawn. */
type Placement = Readonly<Record<string, string>>;

export function readPlacement(fen: string): Placement {
  const placed: Record<string, string> = {};
  fen.split(/[ []/)[0]!.split('/').slice(0, 8).forEach((row, r) => {
    let file = 0;
    for (const [piece] of row.matchAll(/\d|[a-z]~?/gi)) {
      if (/\d/.test(piece)) file += Number(piece);
      else placed['abcdefgh'[file++]! + (8 - r)] = piece;
    }
  });
  return placed;
}

/** What a FEN says besides the pieces on the board, the side to move and castling. */
export interface FenExtras { readonly pocket: string; readonly enPassant: string; readonly counters: string }
const NO_EXTRAS: FenExtras = { pocket: '', enPassant: '-', counters: '0 1' };

export function readExtras(fen: string): FenExtras {
  const [placement = '', , , enPassant = '-', ...counters] = fen.trim().split(/\s+/);
  return { pocket: /\[.*\]$/.exec(placement)?.[0] ?? '', enPassant, counters: counters.join(' ') || NO_EXTRAS.counters };
}

/** A pawn can be taken in passing only while it stands where its double step ended, with the way behind it clear. */
function passable(placed: Placement, turn: string, square: string): boolean {
  const file = square[0]!, white = turn === 'b';
  return square[1] === (white ? '3' : '6') && !placed[square] && !placed[file + (white ? 2 : 7)] && placed[file + (white ? 4 : 5)] === (white ? 'P' : 'p');
}

/** Castling is offered only where king and rook still stand on their own squares; in Chess960 the rules find the rooks. */
export function writeFen(placed: Placement, turn: string, castling: string, extras = NO_EXTRAS, variant: Variant = 'standard'): string {
  const rows = RANKS.map((rank) => [...'abcdefgh'].map((file) => placed[file + rank] ?? '1').join('').replace(/1+/g, (gap) => String(gap.length)));
  const rights = variant === 'chess960' ? castling.replace('-', '') : CASTLES.filter(([right, king, rook]) => castling.includes(right)
    && placed[king] === (right < 'a' ? 'K' : 'k') && placed[rook] === (right < 'a' ? 'R' : 'r')).map(([right]) => right).join('');
  return `${rows.join('/')}${extras.pocket} ${turn} ${rights || '-'} ${passable(placed, turn, extras.enPassant) ? extras.enPassant : '-'} ${extras.counters}`;
}

/** Build a position by hand: drag pieces, or choose one and press the squares it should stand on. */
export function openPositionEditor(doc: Document, ar: boolean, from: Position, flipped: boolean, use: (position: Position) => void): void {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const { variant } = from;
  let placed = readPlacement(from.fen());
  let [, turn = 'w', castling = '-'] = from.fen().split(' ');
  let extras = readExtras(from.fen());
  /** A piece letter to place, '' to erase, or null to pick up and move. */
  let brush: string | null = null;
  let held = '';

  const names: Record<string, string> = ar
    ? { K: 'ملك', Q: 'وزير', R: 'رخ', B: 'فيل', N: 'حصان', P: 'بيدق' }
    : { K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight', P: 'pawn' };
  const nameOf = (piece: string): string => {
    const white = piece < 'a', kind = names[piece[0]!.toUpperCase()]!;
    return ar ? `${kind} ${white ? 'أبيض' : 'أسود'}` : `${white ? 'White' : 'Black'} ${kind}`;
  };
  const art = (piece: string): HTMLElement =>
    el(doc, 'span', { class: `cb-piece cb-p-${piece < 'a' ? 'w' : 'b'}${piece[0]!.toLowerCase()}`, 'aria-hidden': 'true' });

  const board = el(doc, 'div', { class: 'cb-board pe-board', role: 'group', 'aria-label': t('Position editor board', 'رقعة ترتيب القطع') });
  const status = el(doc, 'p', { class: 'rd-status', role: 'status' });
  const fen = el(doc, 'input', { dir: 'ltr', 'aria-label': 'FEN', spellcheck: 'false' });
  const put = (square: string, piece: string): void => {
    const { [square]: _gone, ...others } = placed;
    placed = piece ? { ...others, [square]: piece } : others;
  };

  function press(square: string): void {
    if (brush !== null) put(square, placed[square] === brush ? '' : brush);
    else if (held && held !== square) { put(square, placed[held] ?? ''); put(held, ''); held = ''; }
    else held = held || !placed[square] ? '' : square;
    render(square);
  }

  function render(focus = ''): void {
    const files = [...'abcdefgh'];
    board.replaceChildren(...(flipped ? [...RANKS].reverse() : RANKS).map((rank) =>
      el(doc, 'div', { class: 'cb-row' }, ...(flipped ? [...files].reverse() : files).map((file) => {
        const square = file + rank, piece = placed[square];
        const pale = (file.charCodeAt(0) + rank) % 2 === 0;
        const cell = el(doc, 'button', {
          type: 'button', class: `cb-sq ${pale ? 'cb-light' : 'cb-dark'}${held === square ? ' cb-selected' : ''}`,
          'data-square': square, 'aria-label': `${square} ${piece ? nameOf(piece) : t('empty', 'فارغ')}`,
        }, ...(piece ? [art(piece)] : []));
        cell.addEventListener('click', () => press(square));
        if (piece) {
          cell.draggable = true;
          cell.addEventListener('dragstart', (event) => event.dataTransfer?.setData('text/plain', square + piece));
          // Dropped off the board: the piece is gone.
          cell.addEventListener('dragend', (event) => { if (event.dataTransfer?.dropEffect === 'none') { put(square, ''); render(); } });
        }
        cell.addEventListener('dragover', (event) => event.preventDefault());
        cell.addEventListener('drop', (event) => {
          event.preventDefault();
          const data = /^([a-h][1-8])?([KQRBNP]~?)$/i.exec(event.dataTransfer?.getData('text/plain') ?? '');
          if (!data) return;
          if (data[1]) put(data[1], '');
          put(square, data[2]!);
          render(square);
        });
        return cell;
      }))));
    if (focus) board.querySelector<HTMLElement>(`[data-square=${focus}]`)?.focus({ preventScroll: true });
    fen.value = writeFen(placed, turn, castling, extras, variant);
    for (const [right, box] of boxes) box.checked = castling.includes(right);
    side.value = turn;
    status.textContent = '';
  }

  const tools: HTMLButtonElement[] = [];
  const tool = (value: string | null, name: string, ...content: (Node | string)[]): HTMLButtonElement => {
    const node = el(doc, 'button', { type: 'button', class: 'pe-tool', 'aria-label': name, title: name, 'aria-pressed': String(value === brush) }, ...content);
    node.addEventListener('click', () => {
      brush = value;
      held = '';
      for (const other of tools) other.setAttribute('aria-pressed', String(other === node));
      render();
    });
    if (value) {
      node.draggable = true;
      node.addEventListener('dragstart', (event) => event.dataTransfer?.setData('text/plain', value));
    }
    tools.push(node);
    return node;
  };
  const palette = el(doc, 'div', { class: 'pe-tools', role: 'group', 'aria-label': t('Pieces', 'القطع'), dir: 'ltr' },
    tool(null, t('Move pieces', 'تحريك القطع'), '✥'), ...PIECES.map((p) => tool(p, nameOf(p), art(p))),
    tool('', t('Remove pieces', 'إزالة القطع'), '✕'), ...PIECES.map((p) => tool(p.toLowerCase(), nameOf(p.toLowerCase()), art(p.toLowerCase()))));

  const side = el(doc, 'select', {}, el(doc, 'option', { value: 'w' }, t('White to move', 'الدور على الأبيض')),
    el(doc, 'option', { value: 'b' }, t('Black to move', 'الدور على الأسود')));
  side.setAttribute('aria-label', t('Side to move', 'الطرف الذي عليه الدور'));
  side.addEventListener('change', () => { turn = side.value; render(); });
  const boxes = new Map(CASTLES.map(([right]) => {
    const box = el(doc, 'input', { type: 'checkbox' });
    box.addEventListener('change', () => {
      castling = [...'KQkq'].filter((r) => (r === right ? box.checked : castling.includes(r))).join('');
      render();
    });
    return [right as string, box] as const;
  }));
  const castle = (right: string, name: string): HTMLElement => el(doc, 'label', {}, boxes.get(right)!, name);
  const read = (text: string): void => {
    placed = readPlacement(text);
    [, turn = 'w', castling = '-'] = text.split(/\s+/);
    extras = readExtras(text);
    held = '';
    render();
  };
  fen.addEventListener('change', () => read(fen.value.trim()));
  const plain = (text: string, run: () => void, cls = 'button'): HTMLButtonElement => {
    const node = el(doc, 'button', { type: 'button', class: cls }, text);
    node.addEventListener('click', run);
    return node;
  };
  const done = plain(t('Analyse this position', 'حلّل هذا الوضع'), () => {
    try {
      const position = positionFrom(fen.value, variant);
      dialog.close();
      use(position);
    } catch {
      status.textContent = t('This position cannot be played. Each side needs one king, no pawns on the first or last row, and the side that just moved cannot be in check.',
        'لا يمكن اللعب من هذا الوضع. يجب أن يكون لكل طرف ملك واحد، وألا توجد بيادق على الصف الأول أو الأخير، وألا يكون من لعب للتو في كش.');
    }
  }, 'button primary');

  render();
  const dialog = openDialog(doc, t('Set up a position', 'رتّب وضع'), t('Close', 'إغلاق'),
    el(doc, 'div', { class: 'pe' }, board, el(doc, 'div', { class: 'pe-side' }, palette, side,
      el(doc, 'fieldset', { class: 'pe-castling' }, el(doc, 'legend', {}, t('Castling allowed', 'التبييت المسموح')),
        castle('K', t('White short', 'أبيض قصير')), castle('Q', t('White long', 'أبيض طويل')),
        castle('k', t('Black short', 'أسود قصير')), castle('q', t('Black long', 'أسود طويل'))),
      el(doc, 'div', { class: 'rg-actions' },
        plain(t('Start position', 'وضع البداية'), () => read(Position.initial(variant).fen())),
        plain(t('Clear', 'أفرغ الرقعة'), () => read('8/8/8/8/8/8/8/8 w - - 0 1')),
        plain(t('Flip', 'اقلب'), () => { flipped = !flipped; render(); })),
      fen, status, done)));
  dialog.classList.add('rd-wide');
}
