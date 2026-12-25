import type { GambitClient } from '../api/client.js';
import type { GameReviewResponse, OutsideGameReviewRequest } from '../api/models.js';
import { Position } from '@chess-platform/core';
import type { Square } from '../core/board.js';
import { GRADE_COLORS } from '../ui/grade-mark.js';
import { classifyFailure } from './analysis-controller.js';
import type { OpenedAnalysis } from './analysis-open.js';
import type { MountedBoard } from './board.js';
import type { Evaluation, mountEvalBar } from './eval-bar.js';
import { lineEnd, pathTo, playMove, type MoveNode } from './move-tree.js';
import type { MoveAudio } from './move-sounds.js';
import type { ReviewStage } from './review-actions.js';
import { mountReviewGuide } from './review-guide.js';
import { keepOutsideReview, keptOutsideReview } from './review-handoff.js';
import { reviewPreferences } from './review-preferences.js';
import { legalTargets, reviewArrow, whiteEvaluation } from './review-walk.js';

const MAX_REVIEW_PLIES = 600;
const RESULTS: readonly string[] = ['1-0', '0-1', '1/2-1/2'];

/** What the server needs to review the main line, or null when this is not a finished game. */
export function outsideReviewRequest({ root, tags, playerColor, gameId }: OpenedAnalysis): OutsideGameReviewRequest | null {
  const moves = pathTo(lineEnd(root));
  const status = moves.at(-1)?.position.status();
  const winner = status?.over && 'winner' in status ? status.winner : null;
  const result = RESULTS.includes(tags['Result'] ?? '') ? tags['Result'] : status?.over ? (winner ? (winner === 'w' ? '1-0' : '0-1') : '1/2-1/2') : undefined;
  if (gameId || !result || !moves.length || moves.length > MAX_REVIEW_PLIES) return null;
  const { variant } = root.position;
  const rating = (tag: string): number | undefined => {
    const value = Number(tags[tag]);
    return Number.isInteger(value) && value >= 100 && value <= 4000 ? value : undefined;
  };
  const whiteRating = rating('WhiteElo'), blackRating = rating('BlackElo');
  return {
    variant, moves: moves.map((move) => move.uci), result: result as OutsideGameReviewRequest['result'],
    ...(root.fen === Position.initial(variant).fen() ? {} : { fen: root.fen }),
    ...(playerColor ? { playerColor } : {}),
    ...(whiteRating ? { whiteRating } : {}), ...(blackRating ? { blackRating } : {}),
  };
}

export interface OutsideReviewPage {
  readonly doc: Document;
  readonly client: GambitClient;
  readonly sounds: MoveAudio;
  readonly ar: () => boolean;
  readonly label: (grade: string) => string;
  /** The position the page stands on. */ readonly node: () => MoveNode;
  /** Stand on a position without its sound. */ readonly go: (node: MoveNode) => void;
  readonly remember: (node: MoveNode, grade: string, evaluation: Evaluation) => void;
  /** Draw the page again, the board included. */ readonly changed: () => void;
}
interface Surface { readonly panel: HTMLElement; readonly board: MountedBoard; readonly bar: ReturnType<typeof mountEvalBar> }

/** The full review of a finished game that was not played here, on the free analysis board. */
export function outsideReview({ doc, client, sounds, ar, label, node, go, remember, changed }: OutsideReviewPage) {
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  let game: OpenedAnalysis | null = null;
  let request: OutsideGameReviewRequest | null = null;
  let review: GameReviewResponse | null = null;
  let walk: readonly MoveNode[] = [];
  /** The move the guide shows; -1 for its summary. */
  let at = -1;
  let surface: Surface | null = null;
  let guide: ReturnType<typeof mountReviewGuide> | null = null;
  /** A review action is showing its own position; `play` takes the player's try. */
  let lent: { readonly fen: string; readonly play: ((uci: string) => void) | null } | null = null;
  let running: AbortController | null = null;
  let percent = 0;
  let note = '';

  const stage: ReviewStage = {
    show(fen, move) {
      const { board, bar } = surface!;
      // Retry shows its position again after a wrong try, and is still asking.
      lent = { fen, play: lent?.play ?? null };
      board.setPosition(fen);
      board.setLastMove(null, null);
      board.view.setReviewSuggestion(null);
      board.setInputEnabled(lent.play !== null);
      if (!move) return;
      board.view.showVerdict(move.uci, move.grade, move.color, move.castle);
      bar.set(reviewPreferences(doc).bar ? move.evaluation : null);
    },
    listen(play) {
      if (!lent) return;
      lent = { ...lent, play };
      surface!.board.setInputEnabled(play !== null);
    },
    hint(target) {
      const { view } = surface!.board;
      if (target.length >= 4) view.setReviewSuggestion(target);
      else view.showVerdict(target + target, '', GRADE_COLORS['best']!, false);
    },
    release() {
      if (!lent) return;
      lent = null;
      changed();
    },
  };

  function shut(): void {
    const open = guide;
    guide = null;
    open?.dispose();
    lent = null;
  }
  function visit(index: number, emit = true): void {
    at = index;
    go(walk[index]!);
    guide?.select(index, emit);
  }
  function finish(): void {
    at = -1;
    go(walk.at(-1)!);
    guide?.select(-1);
  }
  function open(index: number): void {
    if (!review || !surface || !game || guide) return;
    // The player may have added or reordered lines since, so the played moves are found again from the start.
    const nodes: MoveNode[] = [];
    for (const move of review.moves) {
      const next = playMove(nodes.at(-1) ?? game.root, move.move);
      if (!next) return;
      nodes.push(next);
      remember(next, move.classification, whiteEvaluation(move, true));
    }
    walk = nodes;
    const { White: white = '', Black: black = '' } = game.tags;
    guide = mountReviewGuide(surface.panel, review, ar(), label, {
      visit, finish, refresh() { /* the page draws itself when a setting changes */ }, stage, sounds,
      analyse() { shut(); changed(); },
      names: { white, black }, ...(review.playerColor ? {} : { title: t('The game', 'المباراة') }),
    });
    if (index < 0) finish(); else visit(index, false);
  }

  async function run(): Promise<void> {
    if (review) { open(walk.indexOf(node())); return; }
    if (!request || running) return;
    const mine = running = new AbortController();
    percent = 0;
    note = '';
    changed();
    try {
      const found = await client.analysis.review(request, mine.signal, (done, total) => {
        if (running !== mine) return;
        percent = Math.floor(100 * done / total);
        changed();
      });
      if (running !== mine) return;
      running = null;
      review = found;
      keepOutsideReview(doc, request, found);
      open(-1);
    } catch (error) {
      if (running !== mine) return;
      running = null;
      const failure = classifyFailure(error);
      note = failure === 'rate-limited' ? t('Too many reviews at once. Try again in a minute.', 'مراجعات كثيرة متتالية. حاول مرة أخرى بعد دقيقة.')
        : failure === 'active-game' ? t('Finish your live game first.', 'أنهِ مباراتك الجارية أولًا.')
        : t('The review did not finish. Try again.', 'لم تكتمل المراجعة. حاول مرة أخرى.');
      changed();
    }
  }

  return {
    get request() { return request; },
    get review() { return review; },
    get running() { return running !== null; },
    get percent() { return percent; },
    get note() { return note; },
    get open() { return guide !== null; },
    get lent() { return lent; },
    run,
    /** Another game or position took the board. `asked` is what an earlier visit had to review. */
    load(next: OpenedAnalysis, asked = outsideReviewRequest(next)): void {
      running?.abort();
      running = null;
      shut();
      note = '';
      at = -1;
      walk = [];
      game = next;
      request = asked;
      review = request && keptOutsideReview(doc, request);
    },
    /** Whether the game under review is still on the board after a deletion. */
    get whole(): boolean {
      let at: MoveNode | undefined = game?.root;
      for (const uci of request?.moves ?? []) at = at?.children.find((child) => child.uci === uci);
      return at !== undefined;
    },
    /** The page was built, or built again in another language. */
    mount(next: Surface): void {
      const wasOpen = guide !== null;
      shut();
      surface = next;
      if (wasOpen) open(at);
    },
    /** Follow the player to `next`. False when the review has nothing to show there, so it makes room for the free board. */
    follow(next: MoveNode): boolean {
      if (!guide) return false;
      const index = walk.indexOf(next);
      if (index >= 0) visit(index);
      else shut();
      return index >= 0;
    },
    /** A move made on the board. True when the review took it as an answer. */
    answer(uci: string): boolean {
      if (lent) { lent.play?.(uci); return true; }
      if (guide) shut();
      return false;
    },
    targets: (from: string): readonly Square[] => (lent?.play && game ? legalTargets(lent.fen, game.root.position.variant).get(from) ?? [] : []) as readonly Square[],
    arrow: (): ReturnType<typeof reviewArrow> => (at >= 0 && review ? reviewArrow(review.moves[at]!) : [null, false]),
    dispose(): void {
      running?.abort();
      running = null;
      shut();
    },
  };
}
