/** Rated puzzles for the caller (ADR-0183). */
import type { Execute } from './client.js';
import type { PuzzleDifficulty, PuzzleOutcome, PuzzlePlayer, PuzzleTask } from './models.js';

export class PuzzlesApi {
  private readonly execute: Execute;

  constructor(execute: Execute) {
    this.execute = execute;
  }

  player(): Promise<PuzzlePlayer> {
    return this.execute<PuzzlePlayer>({ method: 'GET', path: '/v1/me/puzzles', auth: true });
  }

  /** The same puzzle until it is answered, while it suits the theme and the difficulty. */
  next(theme: string, difficulty: PuzzleDifficulty): Promise<PuzzleTask> {
    return this.execute<PuzzleTask>({ method: 'POST', path: '/v1/me/puzzles/next', auth: true, body: { ...(theme && { theme }), difficulty } });
  }

  /** `solved` when it took no wrong move and no help. */
  answer(id: string, solved: boolean): Promise<PuzzleOutcome> {
    return this.execute<PuzzleOutcome>({ method: 'POST', path: `/v1/me/puzzles/${encodeURIComponent(id)}/answer`, auth: true, body: { solved } });
  }
}
