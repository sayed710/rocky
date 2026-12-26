/** Today's training (ADR-0196): what is planned, what was done, and which days were finished. Kept in this browser. */
import { dailySeed, edgeMate, Position } from '@chess-platform/core';
import { keepText, readKept } from './browser-store.js';
import { streak } from './daily-calendar.js';
import { ENDGAMES } from './endgame-catalog.js';
import type { Remembered, Slip } from './insight-slips.js';
import { OPENINGS, type Opening } from './opening-catalog.js';
import { lineKey, openingSteps } from './opening-play.js';
import type { Solved } from './practice-progress.js';

export type Exercise = 'daily' | 'puzzles' | 'slips' | 'mistakes' | 'openings' | 'endgames' | 'game';
/** `count` things of a kind; `id` is the endgame or opening, `mine` that the player's own games asked for it. */
export interface Step { readonly kind: Exercise; readonly count: number; readonly id?: string; readonly mine?: boolean }
export const MINUTES = [10, 20, 40] as const;
export type Minutes = (typeof MINUTES)[number];
export interface TrainingDay {
  readonly day: number;
  /** Empty until the player has opened the plan. */
  readonly steps: readonly Step[];
  /** What was done today, each thing once. It counts even when it was done before the plan was made. */
  readonly did: Readonly<Partial<Record<Exercise, readonly string[]>>>;
  /** Whose account the plan was made from. */
  readonly owner?: string | undefined;
}
export interface Training { readonly minutes: Minutes; readonly today: TrainingDay; readonly finished: readonly number[] }

const KEY = 'morphy.training';
export const TRAINED = 'morphy:trained';
const DAY_MS = 86_400_000;
const KEPT_DAYS = 400;
const MOST: Readonly<Record<Minutes, { readonly puzzles: number; readonly fix: number }>> = { 10: { puzzles: 5, fix: 3 }, 20: { puzzles: 8, fix: 4 }, 40: { puzzles: 12, fix: 6 } };
const LINES_A_DAY = 2;
/** An opening of the catalogue is the player's when a line of it begins with at least this many of the moves they lose with. */
const SAME_PLIES = 4;

/** The player's own day, which ends at their midnight. */
export const localDay = (at = new Date()): number => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / DAY_MS;

export function readTraining(win: Window, day = localDay()): Training {
  const empty: TrainingDay = { day, steps: [], did: {} };
  try {
    const { minutes, today, finished } = JSON.parse(readKept(win, KEY) ?? '{}') as Partial<Training>;
    return {
      minutes: MINUTES.find((one) => one === minutes) ?? 20,
      today: today?.day === day && Array.isArray(today.steps) && today.did ? today : empty,
      finished: Array.isArray(finished) ? finished.filter(Number.isSafeInteger) : [],
    };
  } catch { return { minutes: 20, today: empty, finished: [] }; }
}

function keep(win: Window, training: Training): Training {
  const { day } = training.today;
  const kept = isFinished(training.today) && !training.finished.includes(day) ? { ...training, finished: [...training.finished, day].slice(-KEPT_DAYS) } : training;
  keepText(win, KEY, JSON.stringify(kept));
  win.dispatchEvent(new Event(TRAINED));
  return kept;
}

/** A day that was finished stays finished when a longer plan is chosen after it. */
export const planDay = (win: Window, minutes: Minutes, steps: readonly Step[], owner?: string): Training => {
  const { today, finished } = readTraining(win);
  return keep(win, { minutes, finished, today: { ...today, steps, owner } });
};

/** Tell the plan that something was done. The same thing twice on one day counts once. */
export function didExercise(win: Window, kind: Exercise, id: string): void {
  const training = readTraining(win), done = training.today.did[kind] ?? [];
  if (done.includes(id)) return;
  keep(win, { ...training, today: { ...training.today, did: { ...training.today.did, [kind]: [...done, id] } } });
}

/** A step for one opening or endgame is done with that one only. Lines are remembered as `opening/line`. */
export const doneOf = ({ did }: TrainingDay, { kind, count, id }: Step): number =>
  Math.min(count, (did[kind] ?? []).filter((one) => !id || one === id || one.startsWith(`${id}/`)).length);
export const isDone = (today: TrainingDay, step: Step): boolean => doneOf(today, step) === step.count;
export const nextStep = (today: TrainingDay): Step | undefined => today.steps.find((step) => !isDone(today, step));
export const isFinished = (today: TrainingDay): boolean => today.steps.length > 0 && !nextStep(today);
/** Days finished one after the other up to today, or to yesterday while today is still open. */
export const daysInARow = ({ finished, today }: Training): number => streak(new Map(finished.map((day) => [day, true])), today.day);

/** What a plan can be made of. */
export interface PlanFacts {
  /** Repeated mistakes known from the player's games, and mistakes from reviews that are due again. */
  readonly slips: number;
  readonly due: number;
  readonly opening: Step;
  readonly endgame: Step;
}

/** A plan of about so many minutes. What there is no time for today comes round on another day. */
export function planFor(day: number, minutes: Minutes, { slips, due, opening, endgame }: PlanFacts): readonly Step[] {
  const { puzzles, fix } = MOST[minutes];
  const mend: Step[] = due ? [{ kind: 'mistakes', count: Math.min(due, fix) }] : slips ? [{ kind: 'slips', count: Math.min(slips, fix) }] : [];
  const turn = <T>(all: readonly T[]): T[] => [all[day % all.length]!];
  const study = minutes === 10 ? turn([...mend, opening, endgame]) : minutes === 20 ? [...mend, ...turn([opening, endgame])] : [...mend, opening, endgame];
  return [{ kind: 'daily', count: 1 }, { kind: 'puzzles', count: puzzles }, ...study, ...(minutes === 40 ? [{ kind: 'game', count: 1 } as const] : [])];
}

/** Steps that ask for more mistakes than there are left, because they were put right elsewhere or found anew, become smaller. */
export function fitSteps({ steps, did }: TrainingDay, left: { readonly slips: number; readonly mistakes: number | undefined }): readonly Step[] {
  return steps.map((step) => {
    const more = step.kind === 'slips' || step.kind === 'mistakes' ? left[step.kind] : undefined;
    return more === undefined ? step : { ...step, count: Math.min(step.count, (did[step.kind]?.length ?? 0) + more) };
  }).filter(({ count }) => count > 0);
}

/** One practised today already, else the first never solved, then those solved with help, then all of them in turn. */
export function endgameOfTheDay(day: number, solved: ReadonlyMap<string, Solved>, did: TrainingDay['did'] = {}): Step {
  const { id } = ENDGAMES.find((one) => one.id === did.endgames?.[0]) ?? ENDGAMES.find((one) => !solved.has(one.id)) ?? ENDGAMES.find((one) => solved.get(one.id) === 1) ?? ENDGAMES[day % ENDGAMES.length]!;
  return { kind: 'endgames', count: 1, id };
}

/** One practised today already, else the opening that costs the player points when the catalogue teaches it, else the next one not learned. */
export function openingOfTheDay(day: number, solved: ReadonlyMap<string, Solved>, fix?: Remembered['fix'], did: TrainingDay['did'] = {}): Step {
  const practised = OPENINGS.find(({ id }) => did.openings?.[0]?.startsWith(`${id}/`));
  const open = ({ id, lines }: Opening): boolean => lines.some((line) => !solved.has(lineKey({ id }, line)));
  const { white = true, moves: lost = [] } = fix ?? {};
  /** How many of the moves they lose with the opening begins with. */
  const shared = ({ lines }: Opening): number => Math.max(...lines.map(({ moves }) => {
    const other = openingSteps(moves.slice(0, lost.length)).findIndex(({ uci }, i) => uci !== lost[i]);
    return other < 0 ? Math.min(moves.length, lost.length) : other;
  }));
  const [closest] = lost.length < 2 ? [] : OPENINGS.filter((one) => one.side === (white ? 'w' : 'b') && open(one)).map((one) => ({ one, plies: shared(one) })).sort((a, b) => b.plies - a.plies);
  const theirs = closest && closest.plies >= Math.min(SAME_PLIES, lost.length) ? closest.one : undefined;
  // Begun ones first, so that an opening is finished before the next.
  const begun = (one: Opening): boolean => open(one) && one.lines.some((line) => solved.has(lineKey(one, line)));
  const { id, lines } = practised ?? theirs ?? OPENINGS.find(begun) ?? OPENINGS.find(open) ?? OPENINGS[day % OPENINGS.length]!;
  return { kind: 'openings', count: Math.min(LINES_A_DAY, lines.length), id, ...(theirs?.id === id ? { mine: true } : {}) };
}

export const slipId = ({ position, uci }: Slip): string => `${position} ${uci}`;
/** The repeated mistakes to look at today: not those done already, and others than yesterday. */
export function slipsOfTheDay(slips: readonly Slip[], { day, steps, did }: TrainingDay): readonly Slip[] {
  const count = steps.find(({ kind }) => kind === 'slips')?.count ?? slips.length;
  const from = (day * count) % Math.max(1, slips.length);
  const left = [...slips.slice(from), ...slips.slice(0, from)].filter((slip) => !did.slips?.includes(slipId(slip)));
  return left.slice(0, Math.max(1, count - (did.slips?.length ?? 0)));
}

/** The position to show for a step: what is about to be played. */
export function stepPosition({ kind, id }: Step, slips: readonly Slip[] = []): string | null {
  if (kind === 'daily') return edgeMate(dailySeed(Math.floor(Date.now() / DAY_MS))).fen();
  if (kind === 'endgames') return ENDGAMES.find((one) => one.id === id)?.fen ?? null;
  if (kind === 'openings') return openingSteps(OPENINGS.find((one) => one.id === id)?.lines[0]?.moves.slice(0, 6) ?? []).at(-1)?.fen ?? null;
  if (kind === 'slips' && slips[0]) return `${slips[0].position} 0 1`;
  return kind === 'game' ? Position.initial().fen() : null;
}
