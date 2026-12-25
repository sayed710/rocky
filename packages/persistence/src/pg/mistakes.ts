import type { Pool } from 'pg';
import type { MistakeCard, MistakesRepository, MistakeTotals, NewMistakeCard } from '../mistakes';

const COLUMNS = `id, user_id AS "userId", game_id AS "gameId", outside, ply, fen, played, accepted, line, grade, box,
  due_at AS "dueAt"`;

/** Postgres-backed {@link MistakesRepository}. */
export class PgMistakesRepository implements MistakesRepository {
  constructor(private readonly pool: Pool) {}

  async add(cards: readonly NewMistakeCard[]): Promise<void> {
    if (cards.length === 0) return;
    await this.pool.query(
      `INSERT INTO mistake_cards (id, user_id, game_id, outside, ply, fen, played, accepted, line, grade, due_at)
       SELECT id, "userId", "gameId", outside, ply, fen, played, accepted, line, grade, "dueAt"
       FROM jsonb_to_recordset($1::jsonb) AS card(id uuid, "userId" uuid, "gameId" uuid, outside boolean, ply integer,
         fen text, played text, accepted jsonb, line jsonb, grade text, "dueAt" timestamptz)
       ON CONFLICT (user_id, fen) DO NOTHING`,
      [JSON.stringify(cards)],
    );
  }

  async due(userId: string, now: Date, limit: number): Promise<readonly MistakeCard[]> {
    const { rows } = await this.pool.query<MistakeCard>(
      `SELECT ${COLUMNS} FROM mistake_cards WHERE user_id = $1 AND due_at <= $2 ORDER BY due_at, id LIMIT $3`, [userId, now, limit]);
    return rows;
  }

  async totals(userId: string, now: Date): Promise<MistakeTotals> {
    const { rows } = await this.pool.query<MistakeTotals>(
      `SELECT count(*) FILTER (WHERE due_at <= $2)::int AS due, count(due_at)::int AS learning,
              (count(*) - count(due_at))::int AS memorised, min(due_at) FILTER (WHERE due_at > $2) AS "nextAt"
       FROM mistake_cards WHERE user_id = $1 AND NOT dropped`, [userId, now]);
    return rows[0]!;
  }

  async find(userId: string, id: string): Promise<MistakeCard | null> {
    const { rows } = await this.pool.query<MistakeCard>(`SELECT ${COLUMNS} FROM mistake_cards WHERE user_id = $1 AND id = $2 AND NOT dropped`, [userId, id]);
    return rows[0] ?? null;
  }

  async schedule(userId: string, id: string, fromBox: number, box: number, dueAt: Date | null): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'UPDATE mistake_cards SET box = $4, due_at = $5 WHERE user_id = $1 AND id = $2 AND box = $3 AND NOT dropped', [userId, id, fromBox, box, dueAt]);
    return rowCount === 1;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'UPDATE mistake_cards SET dropped = true, due_at = NULL WHERE user_id = $1 AND id = $2 AND NOT dropped', [userId, id]);
    return rowCount === 1;
  }
}
