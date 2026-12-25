import type { Glicko2Rating } from './glicko2';

export interface PuzzlePlayer extends Glicko2Rating {
  readonly played: number;
  readonly solved: number;
  /** Puzzles solved in a row, now and at best. */
  readonly streak: number;
  readonly bestStreak: number;
  /** The puzzle handed out and not answered yet. */
  readonly current: string | null;
  /** How hard the latest puzzle was asked to be, in the caller's own terms. */
  readonly difficulty: string;
}

export interface PuzzleAttempt {
  readonly puzzleId: string;
  readonly solved: boolean;
  /** The rating it led to, and by how much it moved. */
  readonly rating: number;
  readonly change: number;
  readonly at: Date;
}

export interface PuzzleRatingsRepository {
  find(userId: string): Promise<PuzzlePlayer | null>;
  /**
   * Hand a puzzle out in place of `held`. A player seen for the first time starts as `fresh`.
   * False when they hold something else by now, as when two pages ask at once.
   */
  assign(userId: string, held: string | null, puzzleId: string, difficulty: string, fresh: Glicko2Rating): Promise<boolean>;
  /** Every puzzle the player has answered. */
  answered(userId: string): Promise<ReadonlySet<string>>;
  /** Close the puzzle the player holds. False when it is no longer theirs, as after the same answer sent twice. */
  record(userId: string, before: PuzzlePlayer, after: PuzzlePlayer, attempt: PuzzleAttempt): Promise<boolean>;
  /** The latest answers, newest first. */
  recent(userId: string, limit: number): Promise<readonly PuzzleAttempt[]>;
}

export class InMemoryPuzzleRatingsRepository implements PuzzleRatingsRepository {
  private readonly players = new Map<string, PuzzlePlayer>();
  private readonly attempts = new Map<string, readonly PuzzleAttempt[]>();

  async find(userId: string): Promise<PuzzlePlayer | null> {
    return this.players.get(userId) ?? null;
  }

  async assign(userId: string, held: string | null, puzzleId: string, difficulty: string, fresh: Glicko2Rating): Promise<boolean> {
    const player = this.players.get(userId) ?? { ...fresh, played: 0, solved: 0, streak: 0, bestStreak: 0, current: null };
    if (player.current !== held) return false;
    this.players.set(userId, { ...player, current: puzzleId, difficulty });
    return true;
  }

  async answered(userId: string): Promise<ReadonlySet<string>> {
    return new Set((this.attempts.get(userId) ?? []).map((attempt) => attempt.puzzleId));
  }

  async record(userId: string, before: PuzzlePlayer, after: PuzzlePlayer, attempt: PuzzleAttempt): Promise<boolean> {
    const held = this.players.get(userId);
    if (!held || held.current !== attempt.puzzleId || held.played !== before.played) return false;
    this.players.set(userId, { ...after, current: null });
    const others = (this.attempts.get(userId) ?? []).filter((kept) => kept.puzzleId !== attempt.puzzleId);
    this.attempts.set(userId, [attempt, ...others]);
    return true;
  }

  async recent(userId: string, limit: number): Promise<readonly PuzzleAttempt[]> {
    return (this.attempts.get(userId) ?? []).slice(0, limit);
  }
}
