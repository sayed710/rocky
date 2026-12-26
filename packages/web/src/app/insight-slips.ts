/** The moves a player repeats, held against the engine; and what the daily plan remembers of them. */
import { Position } from '@chess-platform/core';
import type { AnalysisResponse } from '../api/models.js';
import type { Habit, Tally } from './insight-facts.js';
import { positionKey } from './insight-games.js';
import { expectedPoints } from './move-grade.js';
import type { NameOpening } from './opening-names.js';

export interface Slip {
  readonly position: string;
  readonly white: boolean;
  readonly uci: string;
  readonly san: string;
  /** The engine's move first, then others that keep as much. */
  readonly accepted: readonly string[];
  readonly best: string;
  readonly games: number;
  readonly record: Tally;
  /** The moves that lead there. */
  readonly line: string;
}
/** How many repeated moves the engine is asked about. */
export const SLIPS_CHECKED = 24;
/** A move that gives away this much of the winning chances is a mistake; one within the second number of the best is as good. */
const LOSS = 0.07;
/** A move with a name of its own is somebody's choice, such as a gambit, unless it gives away this much. */
const NAMED_LOSS = 0.15;
const AS_GOOD = 0.03;

const numbered = (moves: Habit['before']): string => moves.map(({ san }, i) => (i % 2 ? san : `${i / 2 + 1}.${san}`)).join(' ');

/** What the engine's answers so far say about each habit, and the positions it still has to look at. */
export function mistakesAmong(habits: readonly Habit[], answer: (position: string) => AnalysisResponse | undefined, nameOf: NameOpening): { readonly ready: Slip[]; readonly questions: string[]; readonly checked: number } {
  const ready: Slip[] = [], questions: string[] = [];
  let checked = 0;
  for (const habit of habits) {
    const before = answer(habit.position), [top] = before?.lines ?? [];
    if (!before) { questions.push(habit.position); continue; }
    if (!top?.moves[0]) { checked++; continue; }
    const best = expectedPoints(top.evaluation);
    const listed = before.lines.find(({ moves }) => moves[0] === habit.uci);
    let kept = listed && expectedPoints(listed.evaluation);
    const from = Position.fromFen(`${habit.position} 0 1`);
    if (kept === undefined) {
      const after = positionKey(from.play(habit.uci).fen()), reply = answer(after);
      if (!reply) { questions.push(after); continue; }
      kept = reply.lines[0] ? 1 - expectedPoints(reply.lines[0].evaluation) : best;
    }
    checked++;
    const line = habit.before.map(({ uci }) => uci);
    const named = nameOf([...line, habit.uci])?.name !== nameOf(line)?.name;
    if (best - kept < (named ? NAMED_LOSS : LOSS)) continue;
    const accepted = before.lines.filter(({ evaluation }) => best - expectedPoints(evaluation) <= AS_GOOD).flatMap(({ moves }) => moves.slice(0, 1));
    const move = from.legalMoves().find((one) => from.toUci(one) === accepted[0]);
    if (!move) continue;
    ready.push({ position: habit.position, white: habit.white, uci: habit.uci, san: habit.san, accepted, best: from.toSan(move), games: habit.record.games, record: habit.record, line: numbered(habit.before) });
  }
  return { ready, questions, checked };
}

export interface Remembered { readonly at: number; readonly slips: readonly Slip[]; readonly fix?: { readonly family: string; readonly white: boolean; readonly moves: readonly string[] } }
const KEY = 'morphy.insights';
export function rememberInsights(win: Window, insights: Remembered): void {
  try { win.localStorage.setItem(KEY, JSON.stringify(insights)); } catch { /* found again next time */ }
}
export function rememberedInsights(win: Window): Remembered | null {
  try {
    const kept = JSON.parse(win.localStorage.getItem(KEY) ?? 'null') as Remembered | null;
    return kept && Array.isArray(kept.slips) ? kept : null;
  } catch { return null; }
}
