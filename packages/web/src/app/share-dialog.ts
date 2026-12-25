import type { Position } from '@chess-platform/core';
import { boardImage } from './board-image.js';
import { el } from './dom.js';
import { browserClipboardWriter, saveFile } from './game-pgn-export.js';
import { openDialog } from './review-dialogs.js';

export interface Shared {
  readonly link: string;
  readonly position: Position;
  /** The move that led here, marked on the image. */
  readonly last: string;
  readonly flipped: boolean;
  readonly pgn: () => Promise<string>;
  /** File name without its ending. */
  readonly name: string;
}

/** Everything a game or a position can be passed on as: a link, FEN, PGN or a picture. */
export function openShare(doc: Document, ar: boolean, shared: Shared): void {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const status = el(doc, 'p', { class: 'rd-status', role: 'status' });
  const say = (text: string): void => status.replaceChildren(el(doc, 'span', {}, text));
  const write = browserClipboardWriter(doc.defaultView?.navigator);
  const button = (text: string, name: string, run: () => void): HTMLButtonElement => {
    const node = el(doc, 'button', { type: 'button', class: 'button', 'aria-label': name }, text);
    node.addEventListener('click', run);
    return node;
  };
  const copy = (name: string, field: HTMLInputElement | HTMLTextAreaElement): HTMLButtonElement =>
    button(t('Copy', 'نسخ'), t(`Copy ${name}`, `انسخ ${name}`), () => {
      const failed = (): void => { field.select(); say(t('Copying is blocked here. The text is selected: copy it yourself.', 'النسخ محظور هنا. النص محدد، انسخه بنفسك.')); };
      if (!write) { failed(); return; }
      void write(Promise.resolve(field.value)).then(() => say(t(`${name} copied.`, `تم نسخ ${name}.`)), failed);
    });
  const field = (name: string, value: string): HTMLElement => {
    const input = el(doc, 'input', { readonly: '', dir: 'ltr', 'aria-label': name });
    input.value = value;
    input.addEventListener('focus', () => input.select());
    return el(doc, 'div', { class: 'rd-field' }, el(doc, 'span', {}, name), input, copy(name, input));
  };

  const pgn = el(doc, 'textarea', { readonly: '', dir: 'ltr', rows: '5', 'aria-label': 'PGN' });
  pgn.placeholder = t('Loading…', 'جارٍ التحميل…');
  const copyPgn = copy('PGN', pgn);
  const savePgn = button(t('Download PGN', 'نزّل PGN'), t('Download PGN', 'نزّل PGN'), () =>
    saveFile(doc, { filename: `${shared.name}.pgn`, text: pgn.value }));
  copyPgn.disabled = savePgn.disabled = true;
  shared.pgn().then((text) => {
    pgn.value = text;
    copyPgn.disabled = savePgn.disabled = false;
  }, () => { pgn.placeholder = t('The PGN could not be loaded. Close and try again.', 'تعذّر تحميل ملف PGN. أغلق وحاول مرة أخرى.'); });

  const picture = el(doc, 'div', { class: 'rd-picture' });
  const saveImage = button(t('Download image', 'نزّل الصورة'), t('Download image', 'نزّل الصورة'), () => {
    picture.querySelector('canvas')?.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = el(doc, 'a', { href: url, download: `${shared.name}.png` });
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }, 'image/png');
  });
  saveImage.disabled = true;
  boardImage(doc, shared.position, shared.flipped, shared.last).then((canvas) => {
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', t('The position on the board', 'الوضع على الرقعة'));
    picture.replaceChildren(canvas);
    saveImage.disabled = false;
  }, () => { picture.textContent = t('The image could not be drawn.', 'تعذّر رسم الصورة.'); });

  openDialog(doc, t('Share', 'مشاركة'), t('Close', 'إغلاق'),
    field(t('Link', 'الرابط'), shared.link),
    field('FEN', shared.position.fen()),
    el(doc, 'div', { class: 'rd-pgn' }, pgn, el(doc, 'div', { class: 'rg-actions' }, copyPgn, savePgn)),
    el(doc, 'div', { class: 'rd-image' }, picture, saveImage),
    status);
}
