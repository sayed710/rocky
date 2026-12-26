/** The games being played right now, and the latest finished ones, with the position on each board (ADR-0187). */
import { flagDeadline } from '@chess-platform/game';
import { replayStoredHistory } from '@chess-platform/game/stored-history';
import type { EventStore, GameSummaryRow, GamesRepository, RatingsRepository, Speed, UsersRepository } from '@chess-platform/persistence';
import { gameSummariesWithPlayers, type GameSummaryWithPlayers } from './game-summary-players';
import type { Clock } from './ports/clock';

const MOST_LIVE = 24;
const MOST_FINISHED = 12;
/** Every page asks for the same thing every few seconds, so one answer serves them all. */
const LIVE_MS = 2_000;
/** Short enough for the page to show how a game ended before it gives its place away. */
const FINISHED_MS = 5_000;

export interface WatchedGame {
  readonly game: GameSummaryWithPlayers;
  readonly fen: string;
  readonly lastMove: string | null;
  /** What each side has left at this moment. Null without a clock. */
  readonly clock: { readonly w: number; readonly b: number } | null;
  /** Whose clock is running. */
  readonly running: 'w' | 'b' | null;
}

/** `ends` is when the side to move runs out of time. */
type Board = Omit<WatchedGame, 'game'> & { readonly ends: number | null };
type Kept = WatchedGame & Board;

export class WatchService {
  private readonly kept = new Map<string, { readonly until: number; readonly games: Promise<readonly Kept[]> }>();

  constructor(
    private readonly repos: { readonly games: GamesRepository; readonly events: EventStore; readonly users: UsersRepository; readonly ratings: RatingsRepository },
    private readonly clock: Clock,
  ) {}

  async live(speed?: Speed): Promise<readonly WatchedGame[]> {
    return this.ticked(await this.once(`live ${speed ?? ''}`, LIVE_MS, async () =>
      this.show(await this.repos.games.live({ ...(speed ? { speed } : {}) }, this.now(), MOST_LIVE), true)));
  }

  async finished(speed?: Speed): Promise<readonly WatchedGame[]> {
    return this.ticked(await this.once(`finished ${speed ?? ''}`, FINISHED_MS, async () =>
      this.show(await this.repos.games.latestFinished(speed, MOST_FINISHED), false)));
  }

  /** What one player is playing now. */
  async of(playerId: string): Promise<readonly WatchedGame[]> {
    return this.ticked(await this.show(await this.repos.games.live({ playerId }, this.now(), MOST_LIVE), true));
  }

  /** An answer can be a moment old, and clocks run meanwhile. */
  private ticked(games: readonly Kept[]): readonly WatchedGame[] {
    return games.map(({ ends, ...shown }) => (ends === null || !shown.clock || !shown.running ? shown
      : { ...shown, clock: { ...shown.clock, [shown.running]: Math.max(0, Math.min(shown.clock[shown.running], ends - this.clock.now())) } }));
  }

  private now(): Date {
    return new Date(this.clock.now());
  }

  private once(key: string, ms: number, load: () => Promise<readonly Kept[]>): Promise<readonly Kept[]> {
    const now = this.clock.now(), kept = this.kept.get(key);
    if (kept && kept.until > now) return kept.games;
    const games = load();
    this.kept.set(key, { until: now + ms, games });
    games.catch(() => this.kept.delete(key));
    return games;
  }

  private async show(rows: readonly GameSummaryRow[], live: boolean): Promise<readonly Kept[]> {
    const [games, boards] = await Promise.all([gameSummariesWithPlayers(rows, this.repos), Promise.all(rows.map((row) => this.board(row.id, live)))]);
    return games.flatMap((game, i) => (boards[i] ? [{ game, ...boards[i] }] : []));
  }

  /** Null for a game that ended while its row still says that it goes on, and for one that cannot be read. */
  private async board(gameId: string, live: boolean): Promise<Board | null> {
    try {
      const stored = await this.repos.events.load(gameId);
      const { game } = replayStoredHistory(gameId, stored);
      const { clock, status, timeControl } = game.snapshot();
      if (live && status.over) return null;
      const lastMove = stored.reduce<string | null>((uci, { event }) => (event.type === 'MovePlayed' ? event.uci : uci), null);
      const ends = live ? flagDeadline(clock, game.turn, timeControl) : null;
      return { fen: game.fen, lastMove, clock: timeControl.kind === 'unlimited' ? null : clock.remaining, running: ends === null ? null : game.turn, ends };
    } catch {
      return null;
    }
  }
}
