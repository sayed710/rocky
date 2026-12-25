import type { MistakeCard, NewMistakeCard } from '@chess-platform/persistence';
import { expectedPoints } from './game-review/accuracy';
import type { GameReviewOutcome } from './game-review/service';

/** Grades worth learning from. An inaccuracy is too fine a point to ask again. */
const LEARNED_GRADES: ReadonlySet<string> = new Set(['mistake', 'miss', 'blunder', 'missed_win']);
/** A second move that keeps almost as much is right too. Expected points, 0-1. */
const AS_GOOD = 0.05;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** How long a card rests after being solved 0, 1, 2… times in a row. Solved once more than this knows, it is memorised. */
const WAITS = [10 * MINUTE, DAY, 3 * DAY, 7 * DAY, 21 * DAY] as const;

/** For an average player: the practice page measures a move the review did not list the same way. */
const points = (kind: 'cp' | 'mate', value: number): number => expectedPoints(kind, value, null);

/** The player's own mistakes in a finished review, as cards to ask from now on. */
export function mistakeCards(review: GameReviewOutcome, player: { readonly userId: string; readonly outside: boolean },
  nextId: () => string, now: Date): NewMistakeCard[] {
  // ponytail: ordinary chess only; the practice page has no drops or variant endings.
  if (review.variant !== 'standard' || !review.playerColor) return [];
  const side = review.playerColor === 'white' ? 'w' : 'b';
  return review.moves.flatMap((move): NewMistakeCard[] => {
    const { before, bestMove: best, bestLine } = move.assessment;
    if (move.fenBefore.split(' ')[1] !== side || !LEARNED_GRADES.has(move.classification) || !best || best === move.move) return [];
    const other = move.alternative;
    const also = other && other.move !== best && other.move !== move.move
      && points(before.evalKind, before.evalValue) - points(other.evaluation.kind, other.evaluation.value) <= AS_GOOD;
    return [{
      id: nextId(), userId: player.userId, gameId: review.gameId, outside: player.outside, ply: move.ply, fen: move.fenBefore,
      played: move.move, accepted: also ? [best, other.move] : [best], line: bestLine[0] === best ? [...bestLine] : [best],
      grade: move.classification, dueAt: now,
    }];
  });
}

/** Where an answer takes a card: on after a right one, back to the start after a wrong one. */
export function nextBox(card: Pick<MistakeCard, 'box'>, right: boolean, now: Date): { readonly box: number; readonly dueAt: Date | null } {
  const box = right ? card.box + 1 : 0;
  const wait = WAITS[box];
  return { box, dueAt: wait === undefined ? null : new Date(now.getTime() + wait) };
}
