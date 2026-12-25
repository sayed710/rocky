import type { Pool } from 'pg';
import type { Glicko2Rating } from '../glicko2';
import type { PuzzleAttempt, PuzzlePlayer, PuzzleRatingsRepository } from '../puzzle-ratings';

/** Postgres-backed {@link PuzzleRatingsRepository}. */
export class PgPuzzleRatingsRepository implements PuzzleRatingsRepository {
  constructor(private readonly pool: Pool) {}

  async find(userId: string): Promise<PuzzlePlayer | null> {
    const { rows } = await this.pool.query<PuzzlePlayer>(
      `SELECT rating, rd, vol, played, solved, streak, best_streak AS "bestStreak", current, difficulty
       FROM puzzle_players WHERE user_id = $1`, [userId]);
    return rows[0] ?? null;
  }

  async assign(userId: string, held: string | null, puzzleId: string, difficulty: string, fresh: Glicko2Rating): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO puzzle_players (user_id, rating, rd, vol, current, difficulty) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) DO UPDATE SET current = EXCLUDED.current, difficulty = EXCLUDED.difficulty
         WHERE puzzle_players.current IS NOT DISTINCT FROM $7`,
      [userId, fresh.rating, fresh.rd, fresh.vol, puzzleId, difficulty, held]);
    return rowCount === 1;
  }

  async answered(userId: string): Promise<ReadonlySet<string>> {
    const { rows } = await this.pool.query<{ id: string }>('SELECT puzzle_id AS id FROM puzzle_attempts WHERE user_id = $1', [userId]);
    return new Set(rows.map((row) => row.id));
  }

  async record(userId: string, before: PuzzlePlayer, after: PuzzlePlayer, attempt: PuzzleAttempt): Promise<boolean> {
    // One statement: the answer is kept only if the puzzle was still the player's to answer.
    const { rowCount } = await this.pool.query(
      `WITH moved AS (
         UPDATE puzzle_players SET rating = $3, rd = $4, vol = $5, played = $6, solved = $7, streak = $8, best_streak = $9, current = NULL
         WHERE user_id = $1 AND current = $2 AND played = $10 RETURNING user_id
       )
       INSERT INTO puzzle_attempts (user_id, puzzle_id, solved, rating, change, at)
       SELECT user_id, $2, $11, $12, $13, $14 FROM moved
       ON CONFLICT (user_id, puzzle_id) DO UPDATE
         SET solved = EXCLUDED.solved, rating = EXCLUDED.rating, change = EXCLUDED.change, at = EXCLUDED.at`,
      [userId, attempt.puzzleId, after.rating, after.rd, after.vol, after.played, after.solved, after.streak, after.bestStreak,
        before.played, attempt.solved, attempt.rating, attempt.change, attempt.at]);
    return rowCount === 1;
  }

  async recent(userId: string, limit: number): Promise<readonly PuzzleAttempt[]> {
    const { rows } = await this.pool.query<PuzzleAttempt>(
      `SELECT puzzle_id AS "puzzleId", solved, rating, change, at FROM puzzle_attempts
       WHERE user_id = $1 ORDER BY at DESC, puzzle_id LIMIT $2`, [userId, limit]);
    return rows;
  }
}
