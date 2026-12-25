import { dateLocale } from '../i18n/metadata.js';
import type { GambitClient } from '../api/client.js';
import type { GameSummary, StudyView } from '../api/models.js';
import { el } from './dom.js';
import { outsideGamesForm } from './outside-games.js';
import { startNode, parsePgn, positionFrom, type ParsedGame, type PgnTags } from './move-tree.js';
import { openDialog } from './review-dialogs.js';
import { SAVED_ANALYSIS, isSavedAnalysis, savedDescription, savedTags } from './saved-analysis.js';

export interface OpenedAnalysis extends ParsedGame { readonly gameId?: string; readonly playerColor?: 'white' | 'black' }

/** A FEN or a PGN, whichever it turns out to be. Throws when it is neither. */
export function readAnalysis(text: string): ParsedGame {
  const value = text.trim();
  if (!value) throw new Error('empty');
  if (/^[1-8pnbrqk]+(\/[1-8pnbrqk]+){7}(\s|$)/i.test(value)) return { root: startNode(positionFrom(value)), tags: {} };
  const parsed = parsePgn(value);
  // Prose has no moves and no tags: say so instead of opening an empty board.
  if (!parsed.root.children.length && !Object.keys(parsed.tags).length) throw new Error('no moves');
  return parsed;
}

const buttonOf = (doc: Document, text: string, run: () => void, cls = 'button'): HTMLButtonElement => {
  const node = el(doc, 'button', { type: 'button', class: cls }, text);
  node.addEventListener('click', run);
  return node;
};

/** Start from anything: pasted text, a file, a finished game or an analysis kept earlier. */
export function openAnalysisPicker(doc: Document, ar: boolean, client: GambitClient,
  session: { readonly userId: string; readonly handle: string } | null, actions: {
    readonly open: (analysis: OpenedAnalysis) => void;
    readonly openGame: (id: string) => void;
    readonly setUp: () => void;
  }, importing = false): void {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const status = el(doc, 'p', { class: 'rd-status', role: 'status' });
  const text = el(doc, 'textarea', { rows: '5', dir: 'ltr', spellcheck: 'false', 'aria-label': t('PGN or FEN', 'نص PGN أو FEN'),
    placeholder: t('Paste a PGN or a FEN here', 'الصق PGN أو FEN هنا') });
  let close = (): void => {};
  const start = (analysis: OpenedAnalysis): void => { close(); actions.open(analysis); };
  const load = (): void => {
    let analysis: ParsedGame;
    try { analysis = readAnalysis(text.value); } catch {
      status.textContent = t('This is not a PGN or a FEN we can read. Check that nothing is missing.', 'هذا النص ليس PGN ولا FEN مفهومًا. تأكّد من أنه كامل.');
      text.focus();
      return;
    }
    start(analysis);
  };
  const file = el(doc, 'input', { type: 'file', accept: '.pgn,.fen,.txt', hidden: '' });
  file.addEventListener('change', () => {
    void file.files?.[0]?.text().then((content) => { text.value = content; load(); });
  });

  const list = (title: string): { root: HTMLElement; fill: (rows: Node[], empty: string) => void } => {
    const body = el(doc, 'div', { class: 'rd-list' }, t('Loading…', 'جارٍ التحميل…'));
    return { root: el(doc, 'details', { class: 'rd-more' }, el(doc, 'summary', {}, title), body),
      fill: (rows, empty) => body.replaceChildren(...(rows.length ? rows : [empty])) };
  };
  const games = list(t('My finished games', 'مبارياتي المنتهية'));
  const saved = list(t('Saved analyses', 'التحليلات المحفوظة'));
  const failed = t('Could not load. Close and try again.', 'تعذّر التحميل. أغلق وحاول مرة أخرى.');
  const nothing = t('Nothing saved yet. Press Save under the board.', 'لا شيء محفوظ بعد. اضغط «احفظ» أثناء التحليل.');
  const day = (iso: string): string => new Date(iso).toLocaleDateString(ar ? dateLocale('ar') : 'en-GB', { day: 'numeric', month: 'short' });
  const gameRow = (game: GameSummary): HTMLElement => {
    const white = game.whiteId === session!.userId;
    const won = game.result === (white ? '1-0' : '0-1');
    const result = game.result === '1/2-1/2' ? t('Draw', 'تعادل') : won ? t('Won', 'فزت') : t('Lost', 'خسرت');
    return buttonOf(doc, `${result} · ${game.opponentHandle ?? '?'} · ${Math.ceil(game.plyCount / 2)} ${t('moves', 'نقلة')} · ${day(game.startedAt)}`,
      () => { dialog.close(); actions.openGame(game.id); }, 'rd-row');
  };
  const studyRow = (study: StudyView): HTMLElement => {
    const row = el(doc, 'div', { class: 'rd-pair' });
    const open = buttonOf(doc, study.name, () => {
      status.textContent = t('Opening…', 'جارٍ الفتح…');
      client.studies.exportPgn(study.id).then((pgn) => start({ root: parsePgn(pgn).root, tags: savedTags(study.description) }))
        .catch(() => { status.textContent = t('This analysis could not be opened.', 'تعذّر فتح هذا التحليل.'); });
    }, 'rd-row');
    let sure = false;
    const remove = buttonOf(doc, t('Delete', 'احذف'), () => {
      if (!sure) { sure = true; remove.textContent = t('Really delete?', 'متأكد؟'); return; }
      client.studies.remove(study.id).then(() => { row.remove(); if (!saved.root.querySelector('.rd-row')) saved.fill([], nothing); },
        () => { status.textContent = t('It could not be deleted. Try again.', 'تعذّر الحذف. حاول مرة أخرى.'); });
    });
    row.append(open, remove);
    return row;
  };
  // The import form comes alone, so nothing is fetched for lists it does not show.
  const outside = outsideGamesForm(doc, ar, ({ pgn, playerColor }) => start({ ...parsePgn(pgn), playerColor }));
  if (importing) {
    const only = openDialog(doc, t('Import a game', 'استيراد مباراة'), t('Close', 'إغلاق'), outside);
    close = () => only.close();
    outside.querySelector('input')!.focus();
    return;
  }
  if (session) {
    client.users.games(session.handle, { limit: 20 }).then(
      (all) => games.fill(all.filter((game) => game.result && game.plyCount > 0).map(gameRow), t('No finished games yet.', 'لا توجد مباريات منتهية بعد.')),
      () => games.fill([], failed));
    // Studies written by hand stay out of this list: it opens one chapter only, and it can delete.
    client.studies.listStudies({ ownerId: session.userId, search: SAVED_ANALYSIS, limit: 50 }).then(
      ({ items }) => saved.fill(items.filter((study) => isSavedAnalysis(study.description)).map(studyRow), nothing),
      () => saved.fill([], failed));
  } else {
    for (const part of [games, saved]) part.fill([], t('Sign in to see them.', 'سجّل الدخول لرؤيتها.'));
  }

  const imports = el(doc, 'details', { class: 'rd-more' }, el(doc, 'summary', {}, t('From Chess.com or Lichess', 'من Chess.com أو Lichess')), outside);
  const dialog = openDialog(doc, t('New analysis', 'تحليل جديد'), t('Close', 'إغلاق'),
    text,
    el(doc, 'div', { class: 'rg-actions' }, buttonOf(doc, t('Load', 'حمّل'), load, 'button primary'), buttonOf(doc, t('Open a file', 'افتح ملف'), () => file.click())),
    file, status,
    el(doc, 'div', { class: 'rg-actions' },
      buttonOf(doc, t('Start position', 'وضع البداية'), () => start(parsePgn(''))),
      buttonOf(doc, t('Set up a position', 'رتّب وضع'), () => { dialog.close(); actions.setUp(); })),
    imports, games.root, saved.root);
  close = () => dialog.close();
}

/** Keep an analysis on the server as a private study. */
export function openSave(doc: Document, ar: boolean, client: GambitClient, suggested: string, variant: string, pgn: string, tags: PgnTags): void {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const status = el(doc, 'p', { class: 'rd-status', role: 'status' });
  const name = el(doc, 'input', { maxlength: '100', 'aria-label': t('Name', 'الاسم') });
  name.value = suggested;
  const save = el(doc, 'button', { type: 'submit', class: 'button primary' }, t('Save', 'احفظ'));
  const form = el(doc, 'form', { class: 'rd-form' }, el(doc, 'label', {}, t('Name', 'الاسم'), name), save, status);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!name.value.trim()) { name.focus(); return; }
    save.disabled = true;
    status.textContent = t('Saving…', 'جارٍ الحفظ…');
    client.studies.create({ name: name.value.trim(), description: savedDescription(tags), visibility: 'private', variant }, pgn).then(({ id }) => {
      const link = el(doc, 'a', { href: `/studies/${id}` }, t('Open it in Studies', 'افتحه في الدراسات'));
      status.replaceChildren(t('Saved. Only you can see it. ', 'تم الحفظ، ولا يراه أحد غيرك. '), link);
      save.hidden = true;
    }, () => {
      save.disabled = false;
      status.textContent = t('It was not saved. Try again.', 'تعذّر الحفظ. حاول مرة أخرى.');
    });
  });
  openDialog(doc, t('Save analysis', 'احفظ التحليل'), t('Close', 'إغلاق'), form);
  name.select();
}
