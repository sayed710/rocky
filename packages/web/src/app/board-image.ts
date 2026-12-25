import type { Position } from '@chess-platform/core';

const SQUARE = 100;
const load = (url: string): Promise<HTMLImageElement> => new Promise((resolve, reject) => {
  const image = new Image();
  image.onload = () => resolve(image);
  image.onerror = () => reject(new Error('piece image'));
  image.src = url;
});

/** Draw a position in the board colours and pieces the player has chosen. */
export async function boardImage(doc: Document, position: Position, flipped: boolean, last: string): Promise<HTMLCanvasElement> {
  const win = doc.defaultView!;
  const canvas = doc.createElement('canvas');
  canvas.width = canvas.height = SQUARE * 8;
  const ctx = canvas.getContext('2d')!;
  // The page's own classes know the chosen artwork, so read it from an element that wears them.
  const probe = doc.createElement('span');
  probe.hidden = true;
  doc.body.append(probe);
  const artwork = (piece: string): string => {
    probe.className = `cb-piece cb-p-${piece}`;
    return /url\("?([^")]+)"?\)/.exec(win.getComputedStyle(probe).backgroundImage)?.[1] ?? '';
  };
  const { board } = position.snapshot();
  const squares = Array.from({ length: 64 }, (_, i) => {
    const file = i % 8, rank = 7 - Math.floor(i / 8);
    const name = 'abcdefgh'[file]! + (rank + 1);
    const piece = board[rank * 16 + file];
    return { file, rank, name, piece, x: (flipped ? 7 - file : file) * SQUARE, y: (flipped ? rank : 7 - rank) * SQUARE };
  });
  const urls = new Map(squares.flatMap(({ piece }) =>
    piece ? [[piece, artwork((piece === piece.toUpperCase() ? 'w' : 'b') + piece.toLowerCase())] as const] : []));
  probe.remove();
  const art = new Map(await Promise.all([...urls].map(async ([piece, url]) => [piece, await load(url)] as const)));
  const style = win.getComputedStyle(doc.documentElement);
  const [light, dark] = ['--light', '--dark'].map((name) => style.getPropertyValue(name).trim());
  ctx.font = '600 20px sans-serif';
  for (const { file, rank, name, piece, x, y } of squares) {
    const pale = (file + rank) % 2 === 1;
    ctx.fillStyle = (pale ? light : dark) || (pale ? '#e8d2a6' : '#8a5a3a');
    ctx.fillRect(x, y, SQUARE, SQUARE);
    if (last && (last.slice(0, 2) === name || last.slice(2, 4) === name)) {
      ctx.fillStyle = 'rgba(190,200,40,.5)';
      ctx.fillRect(x, y, SQUARE, SQUARE);
    }
    ctx.fillStyle = (pale ? dark : light) || '#000';
    if (x === 0) ctx.fillText(name[1]!, 5, y + 22);
    if (y === SQUARE * 7) ctx.fillText(name[0]!, x + SQUARE - 17, SQUARE * 8 - 7);
    const image = piece && art.get(piece);
    if (image) ctx.drawImage(image, x, y, SQUARE, SQUARE);
  }
  return canvas;
}
