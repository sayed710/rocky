import { Position } from '@chess-platform/core';
import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import { GRADE_COLORS } from '../ui/grade-mark.js';
import { mountBoard } from './board.js';
import { moveAudio } from './move-sounds.js';
import { lineSteps, type LineStep } from './review-tactics.js';
import { legalTargets } from './review-walk.js';

export interface SolverPuzzle { readonly id: string; readonly fen: string; readonly line: readonly string[] }
export type SolverPhase = 'asking' | 'watching' | 'done';
export interface SolverEvents {
  /** The first wrong move or the first help, or the end without either, settles how it went. */
  readonly settled: (solved: boolean) => void;
  readonly changed: () => void;
}

/** How long the reply, and each move of a shown solution, takes to come. */
const REPLY_MS = 450;

const mates = ({ fen }: LineStep): boolean => {
  const status = Position.fromFen(fen).status();
  return status.over && status.reason === 'checkmate';
};
export const sideToMove = (fen: string): 'white' | 'black' => (fen.split(' ')[1] === 'w' ? 'white' : 'black');

/** One puzzle on a board, from the first move to the last: what a move does, the hint, the solution, the walk through it. */
export class PuzzleSolver {
  puzzle: SolverPuzzle | null = null;
  phase: SolverPhase = 'asking';
  steps: readonly LineStep[] = [];
  /** Moves of the solution on the board. */
  at = 0;
  /** Another way to mate than the one listed. */
  otherMate: LineStep | null = null;
  hinted = false;
  revealing = false;
  /** The latest wrong move, until the next try. */
  wrong: string | null = null;
  answered: boolean | null = null;
  private readonly sounds: ReturnType<typeof moveAudio>;
  private timer: number | undefined;

  constructor(private readonly win: Window, private readonly on: SolverEvents) {
    this.sounds = moveAudio(win);
  }

  load(puzzle: SolverPuzzle | null): void {
    this.win.clearTimeout(this.timer);
    this.puzzle = puzzle;
    this.phase = 'asking';
    this.steps = puzzle ? lineSteps(puzzle.fen, puzzle.line, puzzle.line.length) : [];
    this.at = 0;
    this.otherMate = this.wrong = this.answered = null;
    this.hinted = this.revealing = false;
  }

  /** The square the next piece stands on. */
  get from(): string { return this.steps[this.at]?.uci.slice(0, 2) ?? ''; }

  play(uci: string): void {
    if (!this.puzzle || this.phase !== 'asking') return;
    const made = lineSteps(this.at ? this.steps[this.at - 1]!.fen : this.puzzle.fen, [uci], 1)[0];
    if (!made) return;
    this.wrong = null;
    if (uci !== this.steps[this.at]!.uci) {
      if (mates(made)) {
        this.otherMate = made;
        void this.sounds.play(made.san);
        this.finish();
        return;
      }
      this.wrong = made.san;
      this.settle(false);
      this.on.changed();
      return;
    }
    this.hinted = false;
    this.step();
    if (this.at >= this.steps.length) { this.finish(); return; }
    this.phase = 'watching';
    this.on.changed();
    this.later(() => {
      this.step();
      this.phase = this.at >= this.steps.length ? 'done' : 'asking';
      this.on.changed();
    });
  }

  hint(): void {
    this.settle(false);
    this.hinted = true;
    this.wrong = null;
    this.on.changed();
  }

  reveal(): void {
    this.settle(false);
    this.wrong = null;
    this.revealing = true;
    this.phase = 'watching';
    const next = (): void => {
      this.step();
      if (this.at >= this.steps.length) this.phase = 'done';
      else this.later(next);
      this.on.changed();
    };
    next();
  }

  /** Walk through the solution once it is over. */
  show(place: number): void {
    this.otherMate = null;
    this.at = place;
    this.on.changed();
  }

  dispose(): void {
    this.win.clearTimeout(this.timer);
    this.sounds.close();
  }

  private later(run: () => void): void { this.timer = this.win.setTimeout(run, REPLY_MS); }
  private step(): void { void this.sounds.play(this.steps[this.at++]!.san); }
  private settle(solved: boolean): void {
    if (this.answered !== null) return;
    this.answered = solved;
    this.on.settled(solved);
  }
  private finish(): void {
    this.settle(true);
    this.phase = 'done';
    this.on.changed();
  }
}

/** The board of a solver. It is made anew when the language changes, and the puzzle on it goes on. */
export function mountSolverBoard({ boardEl, feedbackEl, i18n, solver }: { readonly boardEl: HTMLElement; readonly feedbackEl: HTMLElement; readonly i18n: I18nManager; readonly solver: PuzzleSolver }) {
  let targets = new Map<string, string[]>();
  let drawn = '';
  const board = mountBoard({ boardEl, feedbackEl }, {
    i18n, playerColor: null, onMove: (uci) => solver.play(uci),
    oracle: { setPosition: () => {}, destinations: (from) => (targets.get(from) ?? []) as Square[] },
  });
  return {
    /** `open` lets the player move. */
    paint(open: boolean): void {
      const { puzzle, phase, at, hinted, wrong, steps, otherMate, answered } = solver;
      const asking = open && phase === 'asking', key = [puzzle?.id, phase, asking, at, hinted, wrong, otherMate?.uci].join();
      if (drawn === key) return;
      drawn = key;
      board.setInputEnabled(asking);
      if (!puzzle) { board.setPlayerColor(null); return; }
      const color = sideToMove(puzzle.fen), shown = otherMate && phase === 'done' ? otherMate : steps[at - 1], position = shown?.fen ?? puzzle.fen;
      board.setOrientation(color);
      board.setPlayerColor(color);
      board.setLastMove(null, null);
      targets = legalTargets(position);
      board.setPosition(position);
      if (asking && hinted) board.view.showVerdict(solver.from + solver.from, '', GRADE_COLORS['best']!, false, false);
      else if (shown) {
        const good = shown.byMover && answered !== false;
        board.view.showVerdict(shown.uci, good ? 'best' : '', good ? GRADE_COLORS['best']! : 'var(--last)', shown.san.startsWith('O-O'));
      }
    },
    dispose: () => board.dispose(),
  };
}
