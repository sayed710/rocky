import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { updateRating, type Glicko2Rating, type PuzzlePlayer, type PuzzleRatingsRepository } from '@chess-platform/persistence';
import { HttpError } from './http/errors';

/** A row of the training library: id, position, solution in UCI, rating and space-separated themes. */
export type LibraryPuzzle = readonly [id: string, fen: string, line: readonly string[], rating: number, themes: string];
export type PuzzleLibrary = () => Promise<readonly LibraryPuzzle[]>;

/** Nobody knows a new player's level. A little under the middle of the library greets a beginner kindly. */
const FRESH: Glicko2Rating = { rating: 1200, rd: 350, vol: 0.06 };
/** The library's ratings are settled. */
const PUZZLE_RD = 75;
/** However many are played, a rating stays free to follow the player. */
const LEAST_RD = 60;
const SETTLED_RD = 110;
const LOWEST = 400, HIGHEST = 3200;
export const PUZZLE_DIFFICULTIES = { easier: -250, normal: 0, harder: 250 } as const;
export type PuzzleDifficulty = keyof typeof PUZZLE_DIFFICULTIES;
/** How far from the wanted rating to look, step by step. */
const REACH = [75, 150, 300, 600, 4000] as const;
const TRIES = 60;
const RECENT = 30;

/** The library the site trains with, read once. The web package ships the same file to the browser. */
export function filePuzzleLibrary(path = join(__dirname, '..', '..', 'web', 'public', 'training-v1.json')): PuzzleLibrary {
  let rows: Promise<readonly LibraryPuzzle[]> | undefined;
  return () => {
    rows ??= readFile(path, 'utf8').then((text) => JSON.parse(text) as readonly LibraryPuzzle[]);
    // A failed read may be tried again.
    rows.catch(() => { rows = undefined; });
    return rows;
  };
}

const puzzleView = ([id, fen, line, rating, themes]: LibraryPuzzle) => ({ id, fen, line, rating, themes: themes.split(' ') });

/** Hands out puzzles near a player's level and rates every first answer (ADR-0183). */
export class PuzzleTrainer {
  constructor(
    private readonly repo: PuzzleRatingsRepository,
    private readonly library: PuzzleLibrary | undefined,
    private readonly now: () => number,
    private readonly random: () => number = Math.random,
  ) {}

  async player(userId: string) {
    const [player, recent] = await Promise.all([this.repo.find(userId), this.repo.recent(userId, RECENT)]);
    const { rating, rd, played = 0, solved = 0, streak = 0, bestStreak = 0 }: Glicko2Rating & Partial<PuzzlePlayer> = player ?? FRESH;
    return {
      rating: Math.round(rating), provisional: rd > SETTLED_RD, played, solved, streak, bestStreak,
      recent: recent.map((attempt) => ({ id: attempt.puzzleId, solved: attempt.solved, rating: attempt.rating, change: attempt.change })),
    };
  }

  /** The puzzle the player already holds while it suits what they ask for, so leaving a hard one does not lose it. */
  async next(userId: string, theme: string | undefined, difficulty: PuzzleDifficulty) {
    const rows = await this.rows();
    const player = await this.repo.find(userId);
    const target = Math.min(HIGHEST, Math.max(LOWEST, (player ?? FRESH).rating + PUZZLE_DIFFICULTIES[difficulty]));
    const themed = theme ? rows.filter((row) => row[4].split(' ').includes(theme)) : rows;
    if (themed.length === 0) throw HttpError.validation('no puzzles have this theme', { theme: 'unknown theme' });
    const held = player?.current && themed.find((row) => row[0] === player.current && Math.abs(row[3] - target) <= REACH[1]);
    const chosen = held || await this.pick(userId, themed, target);
    if (!held) await this.repo.assign(userId, chosen[0], FRESH);
    return { puzzle: puzzleView(chosen), player: await this.player(userId) };
  }

  async answer(userId: string, puzzleId: string, solved: boolean) {
    const rows = await this.rows();
    const before = await this.repo.find(userId);
    const puzzle = rows.find((row) => row[0] === puzzleId);
    if (!before || !puzzle || before.current !== puzzleId) throw HttpError.conflict('this puzzle is not waiting for an answer');
    const rated = updateRating(before, [{ rating: puzzle[3], rd: PUZZLE_RD, score: solved ? 1 : 0 }]);
    const streak = solved ? before.streak + 1 : 0;
    const after: PuzzlePlayer = {
      rating: Math.min(HIGHEST, Math.max(LOWEST, rated.rating)), rd: Math.max(LEAST_RD, rated.rd), vol: rated.vol,
      played: before.played + 1, solved: before.solved + (solved ? 1 : 0), streak, bestStreak: Math.max(before.bestStreak, streak), current: null,
    };
    const rating = Math.round(after.rating), change = rating - Math.round(before.rating);
    if (!await this.repo.record(userId, before, after, { puzzleId, solved, rating, change, at: new Date(this.now()) })) {
      throw HttpError.conflict('this puzzle is not waiting for an answer');
    }
    return { change, player: await this.player(userId) };
  }

  private async rows(): Promise<readonly LibraryPuzzle[]> {
    if (!this.library) throw HttpError.unavailable('puzzles are not available');
    return this.library();
  }

  /** One near the level that the player has not met, or, once they have met them all, any near it. */
  private async pick(userId: string, rows: readonly LibraryPuzzle[], target: number): Promise<LibraryPuzzle> {
    let near: LibraryPuzzle[] = [];
    for (const reach of REACH) {
      const within = rows.filter((row) => Math.abs(row[3] - target) <= reach);
      if (within.length === 0) continue;
      // ponytail: a sample instead of the whole band; a player who met nearly all of a band is sent a little further out.
      near = Array.from({ length: Math.min(TRIES, within.length) }, () => within.splice(Math.floor(this.random() * within.length), 1)[0]!);
      const met = await this.repo.answered(userId, near.map((row) => row[0]));
      const fresh = near.find((row) => !met.has(row[0]));
      if (fresh) return fresh;
    }
    return near[0]!;
  }
}
