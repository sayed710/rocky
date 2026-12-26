import type { GameReviewMove } from '../api/models.js';
import type { Variant } from '@chess-platform/core';
import { el } from './dom.js';
import type { Evaluation } from './eval-bar.js';
import { reviewPreferences } from './review-preferences.js';
import { GRADE_COLORS } from '../ui/grade-mark.js';
import { lineMotif, lineSteps, motifSentence } from './review-tactics.js';
import { reviewErrors, whiteEvaluation, whiteToMove } from './review-walk.js';

/** A move drawn on the borrowed board. An empty grade draws no badge. */
export interface ShownMove {
  readonly uci: string;
  readonly grade: string;
  readonly color: string;
  readonly castle: boolean;
  readonly evaluation: Evaluation;
}

/** The finished game's board, lent to a review action. Nothing here reaches the real game. */
export interface ReviewStage {
  show(fen: string, move?: ShownMove): void;
  /** Take moves for the side to move, or stop taking them. */
  listen(play: ((uci: string) => void) | null): void;
  /** Point at one square, or draw an arrow for a whole move. */
  hint(target: string): void;
  release(): void;
}

type Mode = 'explain' | 'best' | 'retry';
const REPLY = '#a39a8c';
const PIECES: Record<string, readonly [string, string]> = {
  K: ['king', 'الملك'], O: ['king', 'الملك'], Q: ['queen', 'الوزير'], R: ['rook', 'الرخ'],
  B: ['bishop', 'الفيل'], N: ['knight', 'الحصان'],
};
const san = (text: string): string => '\u2066' + text + '\u2069';

/** Explain, Best and Retry for the move under review. */
export function reviewActions(root: HTMLElement, ar: boolean, stage: ReviewStage, hooks: {
  /** An action is about to take the board. */ readonly enter: () => void;
  /** Show the reviewed move again. */ readonly back: () => void;
  /** Focus was inside controls that just went away. */ readonly refocus: () => void;
}) {
  const doc = root.ownerDocument;
  const t = (en: string, arabic: string): string => ar ? arabic : en;
  const button = (text: string, run: () => void, name = text): HTMLButtonElement => {
    const node = el(doc, 'button', { type: 'button', class: 'button', 'aria-label': name }, text);
    node.addEventListener('click', run);
    return node;
  };
  let move: GameReviewMove | undefined;
  let variant: Variant = 'standard';
  let asking = false;
  let mode: Mode | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  const openers = {
    explain: button(t('Explain', 'اشرح'), () => explain()),
    best: button(t('Best', 'الأفضل'), () => mode === 'best' ? leave() : best()),
    retry: button(t('Retry', 'حاول مجددًا'), () => retry()),
  };
  openers.best.setAttribute('aria-pressed', 'false');
  const row = el(doc, 'div', { class: 'rg-actions' }, ...Object.values(openers));
  const body = el(doc, 'div', { class: 'rg-lab-body' });
  const said = el(doc, 'p', { role: 'status' });
  const controls = el(doc, 'div', { class: 'rg-actions' });
  const panel = el(doc, 'div', { class: 'rg-lab', role: 'group' }, body, said, controls);
  row.hidden = panel.hidden = true;

  // A new node, so a screen reader also hears the same sentence twice.
  const say = (text: string): void => said.replaceChildren(el(doc, 'span', {}, text));
  const bestLine = (m: GameReviewMove) => {
    const { bestMove, bestLine: line } = m.assessment;
    return bestMove ? lineSteps(m.fenBefore, line[0] === bestMove ? line : [bestMove], undefined, variant) : [];
  };
  /** With best play the position keeps the value it had before the move. */
  const expected = (m: GameReviewMove): Evaluation => whiteEvaluation(m, false);
  const starred = (m: GameReviewMove, uci: string, text: string): ShownMove =>
    ({ uci, grade: 'best', color: GRADE_COLORS['best']!, castle: text.startsWith('O-O'), evaluation: expected(m) });

  const escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || doc.querySelector(':popover-open,dialog[open]')) return;
    event.preventDefault();
    leave();
  };

  function open(next: Mode, name: string): GameReviewMove | undefined {
    if (!move) return undefined;
    reset();
    hooks.enter();
    mode = next;
    panel.hidden = false;
    panel.setAttribute('aria-label', name);
    root.classList.toggle('rg-busy', next !== 'best');
    body.replaceChildren();
    controls.replaceChildren();
    doc.addEventListener('keydown', escape);
    return move;
  }

  /** Give the board back without choosing what it shows next. */
  function reset(): void {
    if (!mode) return;
    const lostFocus = panel.contains(doc.activeElement);
    mode = null;
    asking = false;
    clearInterval(timer);
    panel.hidden = true;
    root.classList.remove('rg-busy');
    openers.best.setAttribute('aria-pressed', 'false');
    doc.removeEventListener('keydown', escape);
    stage.release();
    if (lostFocus) hooks.refocus();
  }

  function leave(): void {
    if (!mode) return;
    const opener = openers[mode];
    reset();
    hooks.back();
    opener.focus({ preventScroll: true });
  }

  function explain(): void {
    const m = open('explain', t('Engine line', 'تفرّع المحرك'));
    if (!m) return;
    const steps = bestLine(m);
    // The ideas are read by the rules of ordinary chess.
    const motif = variant === 'standard' ? lineMotif(m.fenBefore, steps.map((step) => step.uci)) : null;
    const sentence = motif && motifSentence(motif, ar);
    // The line plays by itself; taking a step takes over.
    const step = (to: number): void => { clearInterval(timer); go(to); };
    const names = steps.map(({ san: text }, i) => {
      const name = el(doc, 'button', { type: 'button' }, text);
      name.addEventListener('click', () => step(i));
      return name;
    });
    const previous = button('‹', () => step(at - 1), t('Previous step', 'الخطوة السابقة'));
    const next = button('›', () => step(at + 1), t('Next step', 'الخطوة التالية'));
    const done = button(t('Done', 'تم'), leave);
    done.classList.add('primary');
    body.append(el(doc, 'div', { class: 'rg-line', dir: 'ltr' }, ...names));
    if (sentence) body.append(el(doc, 'p', {}, sentence));
    controls.append(previous, next, done);
    let at = 0;
    const go = (index: number): void => {
      const step = steps[index];
      if (!step) return;
      at = index;
      if (at === steps.length - 1) clearInterval(timer);
      stage.show(step.fen, at === 0 ? starred(m, step.uci, step.san) : {
        uci: step.uci, grade: '', color: step.byMover ? GRADE_COLORS['best']! : REPLY,
        castle: step.san.startsWith('O-O'), evaluation: expected(m),
      });
      names.forEach((name, i) => {
        if (i === at) name.setAttribute('aria-current', 'step');
        else name.removeAttribute('aria-current');
      });
      say(san(step.san) + ' · ' + san(at + 1 + ' / ' + steps.length));
      const focused = doc.activeElement;
      previous.disabled = at === 0;
      next.disabled = at === steps.length - 1;
      if (next.disabled && focused === next) done.focus({ preventScroll: true });
      if (previous.disabled && focused === previous) next.focus({ preventScroll: true });
    };
    go(0);
    if (steps.length > 1) timer = setInterval(() => go(at + 1), reviewPreferences(doc).delay * 1000);
    panel.scrollIntoView?.({ block: 'nearest' });
    done.focus({ preventScroll: true });
  }

  function best(): void {
    const m = open('best', t('Best move', 'أفضل نقلة'));
    const step = m && bestLine(m)[0];
    if (!step) return;
    openers.best.setAttribute('aria-pressed', 'true');
    stage.show(step.fen, starred(m, step.uci, step.san));
    say('★ ' + san(step.san) + ' · ' + san(whiteEvaluation(m, false).text));
  }

  function retry(): void {
    const m = open('retry', t('Retry this position', 'أعد تجربة هذا الوضع'));
    const answer = m && bestLine(m)[0];
    if (!answer) return;
    asking = true;
    let hints = 0;
    const from = answer.uci.slice(0, 2);
    const point = (): void => {
      if (hints) stage.hint(hints === 1 ? from : answer.uci);
    };
    const hint = button(t('Hint', 'تلميح'), () => {
      hints++;
      point();
      const piece = PIECES[answer.san[0]!] ?? ['pawn', 'البيدق'];
      const where = from.endsWith('@') ? t('Drop a ' + piece[0] + ' from your hand.', 'أنزل ' + piece[1] + ' من القطع التي في يدك.')
        : t('Move the ' + piece[0] + ' on ' + san(from) + '.', 'حرّك ' + piece[1] + ' الموجود على ' + san(from) + '.');
      say(hints === 1 ? where :
        t('Play ' + san(answer.san) + '.', 'العب ' + san(answer.san) + '.'));
      if (hints < 2) return;
      exit.focus({ preventScroll: true });
      hint.hidden = true;
    });
    const exit = button(t('Leave', 'خروج'), leave);
    controls.append(hint, exit);
    const play = (uci: string): void => {
      const tried = lineSteps(m.fenBefore, [uci], 1, variant)[0];
      if (!tried || (uci !== answer.uci && !tried.san.endsWith('#'))) {
        stage.show(m.fenBefore);
        point();
        say((tried ? san(tried.san) + ' · ' : '') + t('Not the best here. Try again.', 'ليست أفضل نقلة هنا. حاول مرة أخرى.'));
        return;
      }
      asking = false;
      stage.show(tried.fen, starred(m, uci, tried.san));
      stage.listen(null);
      hint.hidden = true;
      exit.textContent = t('Done', 'تم');
      exit.setAttribute('aria-label', exit.textContent);
      say('★ ' + san(tried.san) + ' · ' + t('Correct, well found!', 'صحيح، أحسنت!'));
    };
    stage.show(m.fenBefore);
    stage.listen(play);
    say(whiteToMove(m) ? t('Find a better move for White on the board.', 'ابحث عن نقلة أفضل للأبيض على الرقعة.') :
      t('Find a better move for Black on the board.', 'ابحث عن نقلة أفضل للأسود على الرقعة.'));
    panel.scrollIntoView?.({ block: 'nearest' });
    hint.focus({ preventScroll: true });
  }

  return {
    row, panel, reset,
    get busy() { return mode !== null; },
    /** Retry withholds the answer everywhere until it is found. */
    get asking() { return asking; },
    /** Offer what makes sense for a move, or for none: a good move is explained, never replaced. */
    offer(next: GameReviewMove | undefined, played: Variant): void {
      variant = played;
      // A piece dropped from the hand has no square to come from, so the board cannot show it.
      const line = next ? bestLine(next) : [];
      move = line.length && !line.some((step) => step.uci.includes('@')) ? next : undefined;
      const better = move !== undefined && move.assessment.bestMove !== move.move;
      openers.explain.hidden = !move;
      openers.best.hidden = !better;
      openers.retry.hidden = !better || !reviewErrors.has(move!.classification);
    },
  };
}
