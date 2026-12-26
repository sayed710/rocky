import type { AnalysisEvaluation, AnalysisResponse } from '../api/models.js';

/** `same` as the master played, `as-good` in the engine's eyes, or something `other`. */
export type GuessVerdict = 'same' | 'as-good' | 'other';
export const GUESS_POINTS: Readonly<Record<GuessVerdict, number>> = { same: 3, 'as-good': 2, other: 0 };
export const GUESS_LINES = 5;

/** A guess may be this much weaker, in hundredths of a pawn, and still be as good. */
const AS_GOOD_CP = 20;
const MATE = 100_000;
const worth = ({ type, value }: AnalysisEvaluation): number => (type === 'mate' ? Math.sign(value) * (MATE - Math.abs(value)) : value);

/** `before` is what the engine said about the position the move was guessed in, when it said anything. */
export function judgeGuess(guess: string, played: string, before?: AnalysisResponse): GuessVerdict {
  if (guess === played) return 'same';
  const line = (uci: string) => before?.lines.find(({ moves }) => moves[0] === uci);
  const mine = line(guess), theirs = line(played);
  if (!mine) return 'other';
  // The engine's list is its best moves: one that is on it beats one that is not.
  return !theirs || worth(mine.evaluation) >= worth(theirs.evaluation) - AS_GOOD_CP ? 'as-good' : 'other';
}
