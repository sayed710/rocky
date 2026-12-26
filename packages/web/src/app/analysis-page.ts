import type { GambitClient } from '../api/client.js';
import type { AnalysisEvaluation, AnalysisResponse, GameReviewClassification, OpeningExplorationResponse, OutsideGameReviewRequest } from '../api/models.js';
import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import type { LegalMoveOracle } from '../ports/move-oracle.js';
import { GRADE_COLORS, NEUTRAL_GRADE, gradeMark } from '../ui/grade-mark.js';
import { gameReviewSupportsVariant, leelaEnabled } from './capabilities-nav.js';
import { formatEvaluation } from './analysis-format.js';
import { moveTable } from './analysis-moves.js';
import { openAnalysisPicker, openSave, type OpenedAnalysis } from './analysis-open.js';
import { practiceMove, type PracticeLevel } from './analysis-practice.js';
import { mountBoard } from './board.js';
import { BOT_ENGINES, ENGINE_NAMES } from './bot-levels.js';
import { el } from './dom.js';
import { mountEvalBar, type Evaluation } from './eval-bar.js';
import { gradeLabel } from './game-review-annotation.js';
import { gradeMove } from './move-grade.js';
import { moveAudio } from './move-sounds.js';
import { lineEnd, onMainLine, parsePgn, pathTo, playMove, positionFrom, promoteLine, removeFrom, rootOf, startNode, toPgn, moveNumber, variantNamed,
  type MoveNode, type PgnTags } from './move-tree.js';
import { MAX_OPENING_PLIES } from './opening-controller.js';
import { outsideReview } from './outside-review.js';
import { openPositionEditor } from './position-editor.js';
import { positionEngine, type EngineState } from './position-engine.js';
import { openDialog, openReviewSettings } from './review-dialogs.js';
import { keptReview } from './review-handoff.js';
import { onReviewPreferences, reviewPreferences, setReviewPreferences, type ReviewPreferences } from './review-preferences.js';
import { analysisPath } from './router.js';
import { openShare } from './share-dialog.js';
import { onStepKeys } from './step-keys.js';
import { askTablebase, inTablebase, type TableAnswer } from './tablebase.js';

export interface AnalysisPageOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  /** Settles once the saved sign-in has been tried. */
  readonly restored: Promise<unknown>;
  readonly session: () => { readonly userId: string; readonly handle: string } | null;
  /** What this server offers. */
  readonly capabilities?: Promise<unknown>;
}

/** What the history entry remembers of an analysis: every line, the position on the board, and the game to review. */
interface KeptAnalysis {
  readonly pgn: string;
  readonly at: readonly string[];
  readonly playerColor: OpenedAnalysis['playerColor'];
  readonly review: OutsideGameReviewRequest | null;
}

const LINE_MOVES = 12;
const BOOK_MOVES = 6;
/** A tablebase that did not answer is left alone for this long. */
const TABLE_AGAIN_MS = 15_000;
const GRADE_KEYS = {
  brilliant: 'game.review.classification.brilliant', great: 'game.review.classification.great', best: 'game.review.classification.best',
  excellent: 'game.review.classification.excellent', good: 'game.review.classification.good', book: 'game.review.classification.book',
  inaccuracy: 'game.review.classification.inaccuracy', mistake: 'game.review.classification.mistake', miss: 'game.review.classification.miss',
  missed_win: 'game.review.classification.missedWin', blunder: 'game.review.classification.blunder',
} as const satisfies Record<GameReviewClassification, string>;
const ltr = (text: string): string => `\u2066${text}\u2069`;

const evaluationOf = (value: AnalysisEvaluation, fen: string): Evaluation => {
  const mine = fen.split(' ')[1] === 'b' ? -value.value : value.value;
  return { score: value.type === 'mate' ? Math.sign(mine) : Math.tanh(mine / 400), text: formatEvaluation(value, fen) };
};

/** The free analysis board: any position, any line, with the engine and the opening book beside it. */
export function mountAnalysisPage({ doc, root: page, client, i18n, restored, session, capabilities }: AnalysisPageOptions) {
  const win = doc.defaultView!;
  const sounds = moveAudio(win);
  const query = new URLSearchParams(win.location.search);
  let tags: PgnTags = {};
  let node = startNode(parsePgn('').root.position);
  let gameId = '';
  let playerColor: OpenedAnalysis['playerColor'];
  let flipped = query.get('flip') === '1';
  let practice: { readonly side: string; readonly level: PracticeLevel } | null = null;
  let known = new Map<MoveNode, { readonly grade: string; readonly evaluation: Evaluation }>();
  const openings = new Map<string, OpeningExplorationResponse | null>();
  const tables = new Map<string, TableAnswer | null>();
  /** What the board shows, so that only a real change is drawn. */
  let painted: MoveNode | null = null;
  let disposed = false;
  let draw = (): void => {};
  let tearDown = (): void => {};

  const engine = positionEngine((body) => client.analysis.analyse(body), () => draw());
  const variantOf = (at: MoveNode) => at.position.variant;
  let offered: unknown = null;
  void capabilities?.then((payload) => { offered = payload; if (!disposed) { draw(); look(); } }, () => { /* only what every server has */ });
  /** Leela knows ordinary chess and Chess960; every other game stays with the usual engine. */
  const canAskLeela = (at: MoveNode): boolean => leelaEnabled(offered) && ['standard', 'chess960'].includes(variantOf(at));
  const question = (at: MoveNode) => ({
    fen: at.fen, variant: variantOf(at), ...(reviewPreferences(doc).leela && canAskLeela(at) ? { engine: 'leela' as const } : {}),
  });
  const answer = (at: MoveNode | null): AnalysisResponse | undefined => (at ? engine.answer(question(at)) : undefined);
  const uciPath = (at: MoveNode): string[] => pathTo(at).map((step) => step.uci);
  const openingKey = (at: MoveNode): string => uciPath(at).join(' ');
  const usualStart = (at: MoveNode): boolean => {
    const { fen, position } = rootOf(at);
    return position.variant === 'standard' && fen === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  };
  const inBook = (at: MoveNode): boolean => {
    const book = usualStart(at) ? openings.get(openingKey(at)) : null;
    return !!book && book.found && !book.outOfBook;
  };

  const outside = outsideReview({
    doc, client, sounds, ar: () => i18n.locale === 'ar', label: (name) => gradeLabel(i18n, name),
    node: () => node, go: (next) => go(next, false), changed: () => { painted = null; draw(); look(); },
    remember: (at, grade, value) => { known.set(at, { grade, evaluation: value }); },
  });

  /** The value of a finished position, read from the rules instead of the engine. */
  function ending(at: MoveNode): (Evaluation & { readonly winner: string | null }) | null {
    const status = at.position.status();
    if (!status.over) return null;
    const winner = 'winner' in status ? status.winner ?? null : null;
    return winner ? { winner, score: winner === 'w' ? 1 : -1, text: winner === 'w' ? '1-0' : '0-1' } : { winner, score: 0, text: '½-½' };
  }
  function evaluation(at: MoveNode): Evaluation | null {
    const line = answer(at)?.lines[0];
    return ending(at) ?? (line ? evaluationOf(line.evaluation, at.fen) : known.get(at)?.evaluation ?? null);
  }
  function gradeOf(at: MoveNode): string | undefined {
    const kept = known.get(at)?.grade;
    if (kept) return kept;
    if (!at.parent) return undefined;
    if (inBook(at)) return 'book';
    const before = answer(at.parent), end = ending(at), after = answer(at)?.lines[0]?.evaluation;
    if (!before || (!end && !after)) return undefined;
    const mover = at.parent.position.turn;
    return gradeMove({
      before, variant: variantOf(at), uci: at.uci, after: end ? null : after!,
      ...(end ? { ended: end.winner === null ? 0.5 : end.winner === mover ? 1 : 0 } : {}),
      recapture: at.parent.san.includes('x') && at.parent.uci.slice(2, 4) === at.uci.slice(2, 4),
    }) ?? undefined;
  }

  function askOpening(at: MoveNode): void {
    const key = openingKey(at);
    if (!usualStart(at) || at.ply > MAX_OPENING_PLIES || openings.has(key) || !session()) return;
    openings.set(key, null);
    client.analysis.exploreOpening({ variant: 'standard', moves: uciPath(at) }).then((book) => {
      openings.set(key, book);
      if (!disposed) draw();
    }, () => { openings.delete(key); });
  }

  /**
   * What the endgame tablebase says. It answers any browser, so it is asked only about a position our own engine
   * has answered: the server refuses that to a player with a live game (ADR-0184).
   */
  function tableOf(at: MoveNode): TableAnswer | null {
    const { fen } = at;
    if (!answer(at) || variantOf(at) !== 'standard' || !inTablebase(fen)) return null;
    if (!tables.has(fen)) {
      tables.set(fen, null);
      askTablebase(fen).then((table) => {
        tables.set(fen, table);
        if (!disposed) draw();
      }, () => { win.setTimeout(() => tables.delete(fen), TABLE_AGAIN_MS); });
    }
    return tables.get(fen)!;
  }

  function look(): void {
    const { engine: on, lines } = reviewPreferences(doc);
    const parent = node.parent && !known.has(node) ? [node.parent] : [];
    engine.want(on && !practice && !outside.running && !outside.open && session() ? [node, ...parent].filter((at) => !ending(at)).map(question) : [], lines);
    if (session()) askOpening(node);
  }

  /**
   * A reload or Back opens what is on the board now. The address holds the game at this move, or the starting
   * position; it cannot hold a whole analysis, so the page's own history entry does.
   */
  function address(): void {
    const start = rootOf(node);
    const { analysis: _before, ...state } = (win.history.state ?? {}) as Record<string, unknown>;
    const analysis: KeptAnalysis = { pgn: toPgn(start, tags), at: uciPath(node), playerColor, review: outside.request };
    win.history.replaceState(gameId || !start.children.length ? state : { ...state, analysis }, '', analysisPath(gameId ? { game: gameId, ply: onMainLine(node) ? node.ply : 0, flipped }
      : usualStart(node) ? { flipped } : { fen: start.fen, variant: variantOf(node), flipped }));
  }

  /** Stand on a position. Everything on the page follows from `node`. `played` when the player just moved there on the board. */
  function go(next: MoveNode, sound = true, played = false): void {
    const moved = next !== node;
    node = next;
    if (moved && sound && next.san) void sounds.play(next.san, known.get(next)?.grade ?? '');
    address();
    draw();
    look();
    void reply(played);
  }
  function open(analysis: OpenedAnalysis, start = analysis.root, asked?: KeptAnalysis['review']): void {
    ({ tags, playerColor } = analysis);
    gameId = analysis.gameId ?? '';
    practice = null;
    known = new Map();
    let at = analysis.root;
    const kept = gameId ? keptReview(doc, gameId) : [];
    for (const { uci, grade, evaluation: value } of kept) {
      const next = at.children[0];
      if (next?.uci !== uci) break;
      at = next;
      known.set(at, { grade, evaluation: value });
    }
    outside.load(analysis, asked);
    go(start, false);
  }

  /** The computer's turn in practice. Stepping back to a move it already answered does not make it answer again. */
  async function reply(played: boolean): Promise<void> {
    const at = node;
    if (!practice || at.position.turn === practice.side || (at.children.length && !played) || ending(at)) return;
    const { level } = practice;
    try {
      const { lines } = await client.analysis.analyse({ ...question(at), movetimeMs: 400, multiPv: level === 'hard' ? 1 : 5 });
      const uci = practiceMove(lines, level);
      if (disposed || !practice || node !== at || !uci) return;
      const next = playMove(at, uci);
      if (next) go(next);
    } catch {
      if (disposed || node !== at || !practice) return;
      setTimeout(() => { if (!disposed && node === at) void reply(played); }, 4000);
    }
  }

  function build(): void {
    const ar = i18n.locale === 'ar';
    const t = (en: string, arabic: string): string => (ar ? arabic : en);
    const button = (text: string, name: string, run: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls, title: name, 'aria-label': name }, text);
      made.addEventListener('click', run);
      return made;
    };
    const prefs = (): ReviewPreferences => reviewPreferences(doc);

    // --- Board ---
    const boardEl = el(doc, 'section', { id: 'lab-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const markTools = el(doc, 'div', { id: 'lab-board-mark-tools' });
    const pockets = ['white', 'black'].map((color) => el(doc, 'div', { id: `lab-board-pocket-${color}`, class: 'pocket', role: 'group', hidden: '' }));
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });

    // --- Engine ---
    const engineSwitch = el(doc, 'input', { type: 'checkbox', role: 'switch', 'aria-label': t('Engine', 'المحرك') });
    engineSwitch.addEventListener('change', () => setReviewPreferences(doc, { engine: engineSwitch.checked }));
    const depth = el(doc, 'span', { class: 'lab-depth', role: 'status' });
    const count = el(doc, 'select', { 'aria-label': t('Number of lines', 'عدد الخطوط') }, ...[1, 2, 3, 4, 5].map((n) =>
      el(doc, 'option', { value: String(n) }, t(n === 1 ? '1 line' : `${n} lines`, ['خط', 'خطين', '3 خطوط', '4 خطوط', '5 خطوط'][n - 1]!))));
    count.addEventListener('change', () => setReviewPreferences(doc, { lines: Number(count.value) as ReviewPreferences['lines'] }));
    const which = el(doc, 'select', { 'aria-label': t('Which engine', 'أي محرك') }, ...BOT_ENGINES.map((name) => el(doc, 'option', { value: name }, ENGINE_NAMES[name])));
    which.addEventListener('change', () => setReviewPreferences(doc, { leela: which.value === 'leela' }));
    const settings = button('⚙', t('Board settings', 'إعدادات الرقعة'), () => openReviewSettings(doc, ar, false), 'button rg-icon');
    const engineHead = el(doc, 'div', { class: 'lab-engine-head rd-switch' },
      el(doc, 'label', { class: 'lab-engine-name' }, engineSwitch, el(doc, 'strong', {}, t('Engine', 'المحرك'))), depth,
      el(doc, 'div', { class: 'lab-engine-choices' }, which, count, settings));
    const lines = el(doc, 'ol', { class: 'lab-lines', 'aria-label': t('Engine lines', 'خطوط المحرك') });

    // --- What was played ---
    const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' });
    const title = el(doc, 'strong');
    const chip = el(doc, 'strong', { class: 'rg-chip', dir: 'ltr' });
    const said = el(doc, 'p');
    const bubble = el(doc, 'div', { class: 'rg-coach lab-said', 'aria-live': 'polite' }, el(doc, 'div', { class: 'rg-head' }, badge, title, chip), said);

    // --- Moves ---
    const book = el(doc, 'div', { class: 'lab-book', dir: 'ltr', role: 'group', 'aria-label': t('Opening moves', 'نقلات الافتتاح') });
    const moves = el(doc, 'div', { class: 'lab-moves', role: 'group', 'aria-label': t('Moves', 'النقلات') });
    const promote = button(t('Make main line', 'اجعله الخط الرئيسي'), t('Make this the main line', 'اجعل هذا الخط هو الرئيسي'), () => { promoteLine(node); address(); draw(); });
    const cut = button(t('Delete from here', 'احذف من هنا'), t('Delete this move and everything after it', 'احذف هذه النقلة وكل ما بعدها'), () => {
      const root = rootOf(node), before = removeFrom(node);
      if (!outside.whole) outside.load({ root, tags, ...(playerColor ? { playerColor } : {}) });
      go(before, false);
    });
    const edit = el(doc, 'div', { class: 'lab-edit' }, promote, cut);
    const first = button('⇤', t('Start', 'البداية'), () => go(rootOf(node), false));
    const previous = button('‹', t('Previous move', 'النقلة السابقة'), () => { if (node.parent) go(node.parent, false); });
    const next = button('›', t('Next move', 'النقلة التالية'), () => { if (node.children[0]) go(node.children[0]); });
    const last = button('⇥', t('Last move', 'آخر نقلة'), () => go(lineEnd(node)));
    const flip = button('⇅', t('Flip board', 'اقلب الرقعة'), () => { flipped = !flipped; address(); draw(); });
    const nav = el(doc, 'div', { class: 'rg-nav', dir: 'ltr', role: 'group', 'aria-label': t('Step through the moves', 'التنقل بين النقلات') }, first, previous, next, last, flip);

    // --- Actions ---
    const players = (): string => (tags['White'] && tags['White'] !== '?' ? `${tags['White']} – ${tags['Black'] ?? '?'}` : '');
    const setUp = (): void => openPositionEditor(doc, ar, node.position, flipped, (position) => open({ root: startNode(position), tags: {} }));
    const pick = (importing: boolean): void => openAnalysisPicker(doc, ar, client, session(), {
      open(analysis) {
        if (analysis.playerColor) flipped = analysis.playerColor === 'black';
        open(analysis);
      },
      openGame: (id) => void loadGame(id, 0), setUp,
    }, importing);
    const fresh = button(t('New', 'جديد'), t('New analysis', 'تحليل جديد'), () => pick(false));
    const bring = button(t('Import', 'استيراد'), t('Import a game from Chess.com or Lichess', 'استورد مباراة من Chess.com أو Lichess'), () => pick(true));
    bring.id = 'lab-import';
    const save = button(t('Save', 'احفظ'), t('Save this analysis', 'احفظ هذا التحليل'), () =>
      openSave(doc, ar, client, players() || t('Analysis', 'تحليل'), variantOf(node), toPgn(rootOf(node), tags), tags));
    const place = button(t('Set up', 'رتّب وضع'), t('Set up a position', 'رتّب وضع'), setUp);
    const train = button(t('Practice', 'تدرّب'), t('Play this position against the computer', 'العب هذا الوضع ضد الحاسوب'), () => {
      if (practice) { practice = null; go(node, false); return; }
      const start = (level: PracticeLevel): void => {
        dialog.close();
        practice = { side: node.position.turn, level };
        go(node, false);
      };
      const level = (name: string, value: PracticeLevel): HTMLButtonElement => button(name, name, () => start(value), 'button');
      const dialog = openDialog(doc, t('Play from here', 'العب من هنا'), t('Close', 'إغلاق'),
        el(doc, 'p', {}, node.position.turn === 'w' ? t('You play White, the side to move. The engine stays hidden until you stop.', 'ستلعب بالأبيض لأن الدور عليه. يبقى المحرك مخفيًا حتى تتوقف.')
          : t('You play Black, the side to move. The engine stays hidden until you stop.', 'ستلعب بالأسود لأن الدور عليه. يبقى المحرك مخفيًا حتى تتوقف.')),
        el(doc, 'div', { class: 'rg-actions' }, level(t('Easy', 'سهل'), 'easy'), level(t('Medium', 'متوسط'), 'medium'), level(t('Hard', 'صعب'), 'hard')));
    });
    const share = button(t('Share', 'شارك'), t('Share', 'شارك'), () => openShare(doc, ar, {
      link: win.location.origin + (gameId && onMainLine(node) ? analysisPath({ game: gameId, ply: node.ply, flipped }) : analysisPath({ fen: node.fen, variant: variantOf(node), flipped })),
      position: node.position, last: node.uci, flipped, name: gameId ? `game-${gameId}` : 'analysis',
      pgn: () => Promise.resolve(toPgn(rootOf(node), tags)),
    }));
    const review = button(t('Game review', 'مراجعة المباراة'), t('Back to the game review', 'العودة إلى مراجعة المباراة'), () => win.location.assign(`/game/${gameId}`));
    const actions = el(doc, 'div', { class: 'lab-actions' }, fresh, bring, save, place, train, share, review);

    // --- The full review of a game played elsewhere ---
    const guide = el(doc, 'div', { class: 'rg-panel', hidden: '' });
    const fullReview = button('', t('Game review', 'مراجعة المباراة'), () => {
      if (session()) void outside.run();
      else win.location.hash = '#auth';
    }, 'button primary');
    const progress = el(doc, 'progress', { max: '100', 'aria-label': t('Reviewing the moves', 'مراجعة النقلات') });
    const reviewNote = el(doc, 'p', { class: 'rd-status', role: 'status' });
    const ask = el(doc, 'div', { class: 'lab-ask' }, fullReview, progress, reviewNote);
    const side = el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Analysis', 'تحليل') },
      guide, ask, engineHead, lines, bubble, book, moves, edit, nav, actions, markTools);
    page.replaceChildren(el(doc, 'h1', { class: 'sr-only', id: 'analysis-page-title' }, t('Analysis board', 'رقعة التحليل')), boardEl, ...pockets, feedback, side);

    const oracle: LegalMoveOracle = {
      setPosition: () => {},
      destinations: (from) => outside.lent ? outside.targets(from) : node.position.legalMoves().map((move) => node.position.toUci(move))
        .filter((uci) => uci.startsWith(from)).map((uci) => uci.slice(2, 4) as Square),
    };
    const board = mountBoard({ boardEl, feedbackEl: feedback }, { oracle, i18n, onMove: (uci) => {
      if (outside.answer(uci)) return;
      const played = playMove(node, uci) ?? playMove(node, uci.slice(0, 4));
      if (played) go(played, true, true);
    } });
    const bar = mountEvalBar(doc, boardEl, t('Evaluation', 'التقييم'));

    const message = (state: EngineState): string => {
      const deep = answer(node)?.lines[0]?.depth;
      if (ending(node)) return t('The game is over here', 'انتهت المباراة هنا');
      switch (state) {
        case 'waiting': return t('Many positions at once, continuing in a moment', 'أوضاع كثيرة متتالية، سيكمل بعد لحظة');
        case 'active-game': return t('Off while you have a live game', 'متوقف ما دامت لديك مباراة جارية');
        case 'unauthenticated': return t('Sign in to use the engine', 'سجّل الدخول لاستخدام المحرك');
        case 'unsupported-variant': return t('No engine for this variant', 'لا يوجد محرك لهذا النوع');
        case 'rejected': return i18n.t('game.analysis.rejected');
        case 'unavailable': case 'failed':
          return deep ? '' : t('The engine did not answer. Switch it off and on to retry.', 'لم يستجب المحرك. أوقفه ثم شغّله من جديد.');
        default: return deep ? t(`Depth ${ltr(String(deep))}`, `عمق ${ltr(String(deep))}`) : t('Thinking…', 'يفكّر…');
      }
    };

    function drawLines(on: boolean): void {
      const found = on ? answer(node)?.lines.slice(0, prefs().lines) ?? [] : [];
      // The room stays reserved while the engine thinks, so nothing under it moves.
      lines.style.setProperty('--lines', String(on && !ending(node) ? prefs().lines : 0));
      lines.replaceChildren(...found.map((line) => {
        const value = evaluationOf(line.evaluation, node.fen);
        const steps: HTMLElement[] = [];
        let position = node.position;
        for (const [i, uci] of line.moves.slice(0, LINE_MOVES).entries()) {
          const move = position.legalMoves().find((m) => position.toUci(m) === uci);
          if (!move) break;
          const [, turn, , , , full] = position.fen().split(' ');
          const number = turn === 'w' ? `${full}.` : i === 0 ? `${full}...` : '';
          const step = el(doc, 'button', { type: 'button' }, number + position.toSan(move));
          step.addEventListener('click', () => {
            let at: MoveNode | null = node;
            for (const each of line.moves.slice(0, i + 1)) at = at && playMove(at, each);
            if (at) go(at);
          });
          steps.push(step);
          position = position.play(move);
        }
        return el(doc, 'li', { dir: 'ltr' }, el(doc, 'strong', { class: 'rg-chip', 'data-ahead': value.score < 0 ? 'black' : 'white' }, value.text),
          el(doc, 'span', { class: 'lab-line' }, ...steps));
      }));
    }

    function openingName(): string {
      if (!usualStart(node)) return '';
      for (let at: MoveNode | null = node; at; at = at.parent) {
        const found = openings.get(openingKey(at));
        if (found?.name) return `${found.name}${found.eco ? ` (${found.eco})` : ''}`;
      }
      return '';
    }

    function drawSaid(): void {
      const grade = practice ? undefined : gradeOf(node);
      const value = practice ? null : evaluation(node);
      const name = openingName();
      badge.hidden = !grade;
      badge.replaceChildren(...(grade ? [gradeMark(doc, grade)] : []));
      const label = grade ? i18n.t(GRADE_KEYS[grade as GameReviewClassification]) : '';
      title.textContent = node.parent ? ltr(moveNumber(node, true) + node.san) + (label ? ` · ${label}` : '') : players() || t('Analysis board', 'رقعة التحليل');
      chip.hidden = !value;
      if (value) {
        chip.textContent = value.text;
        chip.dataset['ahead'] = value.score < 0 ? 'black' : 'white';
      }
      const best = node.parent && answer(node.parent)?.lines[0]?.moves[0];
      const better = best && best !== node.uci && grade && !['book', 'brilliant'].includes(grade)
        ? node.parent!.position.legalMoves().find((m) => node.parent!.position.toUci(m) === best) : undefined;
      const parts = [
        practice ? (node.position.turn === practice.side ? t('Your move.', 'دورك.') : t('The computer is thinking…', 'الحاسوب يفكّر…')) : '',
        better ? t(`The best move was ${ltr(node.parent!.position.toSan(better))}.`, `أفضل نقلة كانت ${ltr(node.parent!.position.toSan(better))}.`) : '',
        name ? ltr(name) : '',
      ].filter(Boolean);
      said.textContent = (ending(node) ? `${endingText(node, ar)} ` : '') + (parts.join(' ')
        || (node.parent || node.children.length ? '' : t('Move a piece, or press New to load a game or a position.', 'حرّك قطعة، أو اضغط «جديد» لتحميل مباراة أو وضع.')));
      paint(grade);
    }

    painted = null;
    let shownGrade: string | undefined;
    function paint(grade: string | undefined): void {
      if (outside.lent) return;
      const { marks, arrows, engine: on } = prefs();
      const shown = marks ? grade : undefined;
      if (painted !== node) {
        board.setPosition(node.fen);
        board.setLastMove(null, null);
      }
      if (node.uci && (painted !== node || shownGrade !== shown)) {
        board.view.showVerdict(node.uci, shown ?? '', shown ? GRADE_COLORS[shown] ?? NEUTRAL_GRADE : 'var(--last)', node.san.startsWith('O-O'), painted !== node);
      }
      painted = node;
      shownGrade = shown;
      if (outside.open) board.view.setReviewSuggestion(...(arrows ? outside.arrow() : [null, false] as const));
      else board.view.setReviewSuggestion(on && arrows && !practice ? answer(node)?.lines[0]?.moves[0] ?? null : null);
    }

    /** The opening book's moves, or in an endgame the tablebase's. */
    function drawBook(engineShown: boolean): void {
      const found = usualStart(node) && !practice ? openings.get(openingKey(node)) : null;
      const table = engineShown && !ending(node) ? tableOf(node) : null;
      const options = table?.moves.slice(0, BOOK_MOVES).map(({ uci, san, ...result }) => ({ uci, text: `${san} ${resultMark(result)}`, name: resultText(result) }))
        ?? found?.continuations.slice(0, BOOK_MOVES).map(({ move, san, name }) => ({ uci: move, text: san ?? move, name })) ?? [];
      const label = table ? `${t('Tablebase', 'جداول النهايات')}: ${resultText(table)}` : t('Book', 'الكتاب');
      book.setAttribute('aria-label', table ? t('Tablebase moves', 'نقلات جداول النهايات') : t('Opening moves', 'نقلات الافتتاح'));
      book.replaceChildren(...(options.length ? [el(doc, 'span', { dir: 'auto' }, label)] : []), ...options.map(({ uci, text, name }) => {
        const step = el(doc, 'button', { type: 'button', ...(name ? { title: name } : {}) }, text);
        step.addEventListener('click', () => { const at = playMove(node, uci); if (at) go(at); });
        return step;
      }));
    }
    type Result = Pick<TableAnswer, 'outcome' | 'mate' | 'unsure'>;
    const whiteWins = ({ outcome }: Result): boolean => (outcome === 'win') === (node.position.turn === 'w');
    const resultText = (result: Result): string => {
      if (result.outcome === 'draw') return t('draw', 'تعادل');
      const winner = whiteWins(result) ? t('White wins', 'الأبيض يفوز') : t('Black wins', 'الأسود يفوز');
      if (result.unsure) return `${winner}${t(', unless the fifty-move rule comes first', '، ما لم تسبقه قاعدة الخمسين نقلة')}`;
      return result.mate ? `${winner}${t(', mate in ', '، مات في ')}${result.mate}` : winner;
    };
    /** Written like the engine's own verdicts, for White. */
    const resultMark = (result: Result): string => {
      if (result.outcome === 'draw') return '½';
      return `${whiteWins(result) ? '' : '-'}${result.mate ? `M${result.mate}` : result.unsure ? '1?' : '1'}`;
    };

    draw = () => {
      const { engine: wanted, lines: shownLines, bar: showBar } = prefs();
      const on = wanted && !practice;
      engineSwitch.checked = wanted;
      engineSwitch.disabled = practice !== null;
      which.hidden = !canAskLeela(node);
      which.value = question(node).engine ?? 'stockfish';
      count.value = String(shownLines);
      // The sign-in form is further down this very page.
      if (!session()) depth.replaceChildren(el(doc, 'a', { href: '#auth' }, t('Sign in to use the engine', 'سجّل الدخول لاستخدام المحرك')));
      else depth.textContent = practice ? t('Hidden while you practise', 'مخفي أثناء التدريب') : wanted ? message(engine.state) : t('Off', 'متوقف');
      board.setOrientation(flipped ? 'black' : 'white');
      board.setInputEnabled(outside.lent ? outside.lent.play !== null : !practice || node.position.turn === practice.side);
      drawLines(on && session() !== null);
      drawSaid();
      drawBook(on && session() !== null);
      if (!outside.lent) bar.set(showBar && !practice && ((on && session()) || known.has(node)) ? evaluation(node) ?? { score: 0, text: '…' } : null);
      moves.replaceChildren(...moveTable(doc, rootOf(node), node, practice ? () => undefined : gradeOf, (at) => { if (!outside.follow(at)) go(at); }));
      const current = moves.querySelector<HTMLElement>('[aria-current]');
      if (current) {
        const box = moves.getBoundingClientRect(), at = current.getBoundingClientRect();
        if (at.top < box.top || at.bottom > box.bottom) moves.scrollTop += at.top - box.top - box.height / 2;
      }
      first.disabled = previous.disabled = !node.parent;
      next.disabled = last.disabled = !node.children.length;
      promote.disabled = onMainLine(node);
      cut.disabled = !node.parent;
      train.textContent = practice ? t('Stop', 'توقّف') : t('Practice', 'تدرّب');
      train.setAttribute('aria-pressed', String(practice !== null));
      train.disabled = !practice && (ending(node) !== null || !session());
      save.disabled = !session();
      review.hidden = !gameId;
      side.classList.toggle('lab-reviewing', outside.open);
      ask.hidden = !outside.request || !!practice || !gameReviewSupportsVariant(offered, outside.request.variant);
      fullReview.disabled = outside.running;
      fullReview.textContent = outside.running ? t(`Reviewing ${ltr(`${outside.percent}%`)}`, `جارٍ المراجعة ${ltr(`${outside.percent}%`)}`)
        : outside.review ? t('Back to the review', 'العودة إلى المراجعة') : t('Game review', 'مراجعة المباراة');
      fullReview.setAttribute('aria-label', fullReview.textContent);
      progress.hidden = !outside.running;
      progress.value = outside.percent;
      reviewNote.textContent = outside.note;
      reviewNote.hidden = !outside.note;
    };
    tearDown = () => { bar.dispose(); board.dispose(); };
    outside.mount({ panel: guide, board, bar });
    draw();
  }

  async function loadGame(id: string, ply: number): Promise<void> {
    const t = (en: string, arabic: string): string => (i18n.locale === 'ar' ? arabic : en);
    try {
      const parsed = parsePgn(await client.games.exportPgn(id));
      let at = parsed.root;
      while (at.ply < ply && at.children[0]) at = at.children[0];
      if (!disposed) open({ ...parsed, gameId: id }, at);
    } catch {
      if (!disposed) openDialog(doc, t('The game did not open', 'تعذّر فتح المباراة'), t('Close', 'إغلاق'),
        el(doc, 'p', {}, t('Check that the game has finished and the link is right, then try again.', 'تأكّد من أن المباراة انتهت وأن الرابط صحيح، ثم حاول مرة أخرى.')));
    }
  }

  build();
  const offKeys = onStepKeys(doc, (key) => {
    // The review steps itself with the arrows.
    if (outside.open && key.startsWith('Arrow')) return false;
    const to = { ArrowRight: node.children[0], ArrowLeft: node.parent, Home: outside.open ? rootOf(node).children[0] : rootOf(node), End: lineEnd(node) }[key];
    if (to && !outside.follow(to)) go(to, key === 'ArrowRight' || key === 'End');
    return to !== undefined;
  });
  const offLocale = i18n.onLocaleChange(() => { tearDown(); build(); });
  const offPreferences = onReviewPreferences(doc, () => { draw(); look(); });
  const askedGame = query.get('game'), askedFen = query.get('fen');
  const kept = ((win.history.state ?? {}) as { analysis?: Partial<KeptAnalysis> }).analysis;
  if (askedGame) void loadGame(askedGame, Number(query.get('ply')) || 0);
  else if (typeof kept?.pgn === 'string') {
    try {
      const parsed = parsePgn(kept.pgn);
      let at = parsed.root;
      for (const uci of kept.at ?? []) at = at.children.find((child) => child.uci === uci) ?? at;
      open({ ...parsed, ...(kept.playerColor ? { playerColor: kept.playerColor } : {}) }, at, kept.review);
    } catch { /* the usual start */ }
  }
  else if (askedFen) {
    try { open({ root: startNode(positionFrom(askedFen, variantNamed(query.get('variant') ?? ''))), tags: {} }); } catch { /* a damaged link opens the usual start */ }
  }
  const signedIn = (): void => { if (!disposed) { draw(); look(); } };
  void restored.then(signedIn, signedIn);

  return {
    onSessionChange: signedIn,
    dispose(): void {
      disposed = true;
      sounds.close();
      outside.dispose();
      engine.dispose();
      offLocale();
      offPreferences();
      offKeys();
      tearDown();
      page.replaceChildren();
    },
  };
}

function endingText(node: MoveNode, ar: boolean): string {
  const status = node.position.status();
  if (!status.over) return '';
  if (status.reason === 'checkmate') return ar ? 'كش مات.' : 'Checkmate.';
  if (status.reason === 'stalemate') return ar ? 'تعادل بالخنق.' : 'Stalemate.';
  return 'winner' in status && status.winner ? (ar ? 'انتهت المباراة بفوز.' : 'The game is won.') : (ar ? 'تعادل.' : 'Draw.');
}
