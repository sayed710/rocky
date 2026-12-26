/** What kind of move each one of a broadcast game was, worked out by our own engine once for everybody (ADR-0200). */
import type { GameReviewClassification } from '../game-review/classification.js';
import type { GameReviewOutcome, GameReviewService } from '../game-review/service.js';
import type { Clock } from '../ports/clock.js';
import type { Logger } from '../ports/logger.js';
import { uuidOf } from '../ports/ids.js';
import type { CloudGame } from './board-cloud.js';

export interface MoveKind {
  readonly kind: GameReviewClassification;
  /** After the move, for White: hundredths of a pawn, or moves to mate. Null when the move ended the game. */
  readonly evaluation: { readonly kind: 'cp' | 'mate'; readonly value: number } | null;
}
export interface MoveKinds { readonly kinds: readonly MoveKind[]; readonly total: number }

const USUAL = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
/** A game nobody has asked about for this long is left where it is. */
const WATCHED_MS = 45_000;
const REST_MS = 30_000;
/** More than the boards of the largest round, so that nobody's game pushes out another that is being followed. */
const KEPT_GAMES = 400;

interface Followed { game: CloudGame; done: GameReviewOutcome | null; askedAt: number; workedAt: number; restUntil: number }

export class BroadcastMoveKinds {
  private readonly games = new Map<string, Followed>();
  private working = false;

  constructor(private readonly review: Pick<GameReviewService, 'review'>, private readonly clock: Clock, private readonly logger: Logger) {}

  /** What is known now. Asking also sets the engine to work on the rest. */
  of(key: string, game: CloudGame): MoveKinds {
    const now = this.clock.now();
    let followed = this.games.get(key);
    followed ??= { game, done: null, askedAt: now, workedAt: 0, restUntil: 0 };
    // The one nobody has asked about for longest stands first and goes first.
    this.games.delete(key);
    this.games.set(key, followed);
    if (this.games.size > KEPT_GAMES) this.games.delete(this.games.keys().next().value!);
    followed.game = game;
    followed.askedAt = now;
    void this.work();
    const moves = known(followed);
    return {
      total: game.moves.length,
      kinds: moves.map(({ classification, assessment: { after }, fenBefore }) => ({
        kind: classification,
        evaluation: after.kind === 'terminal' ? null : { kind: after.evalKind, value: fenBefore.split(' ')[1] === 'w' ? after.evalValue : -after.evalValue },
      })),
    };
  }

  /** One game at a time, a few moves of each in turn, so a long game does not keep the others waiting. */
  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const now = this.clock.now();
        const next = [...this.games.entries()].filter(([, one]) => now - one.askedAt < WATCHED_MS && now >= one.restUntil && known(one).length < one.game.moves.length)
          .sort(([, a], [, b]) => a.workedAt - b.workedAt)[0];
        if (!next) return;
        await this.step(...next);
      }
    } finally { this.working = false; }
  }
  private async step(key: string, one: Followed): Promise<void> {
    const { game } = one, gameId = uuidOf(key), moves = known(one);
    try {
      one.done = await this.review.review({
        gameId, userId: '', signal: AbortSignal.timeout(120_000), both: true,
        // The review goes on from what it knew; the game may have grown since.
        batch: { previous: one.done && moves.length ? { ...one.done, moves, totalPlayerMoves: game.moves.length } : undefined },
        outside: {
          playerColor: null, ratings: { white: null, black: null },
          game: {
            gameId, variant: game.moves[0]!.fenBefore === USUAL ? 'standard' : 'chess960', speed: 'classical', white: 'outside:white', black: 'outside:black',
            result: game.result ?? '1/2-1/2', termination: 'unknown',
            moves: game.moves.map(({ uci, san, fenBefore, by }, i) => ({ ply: i + 1, uci, san, by, fenBefore })),
          },
        },
      }, async () => {});
    } catch (error) {
      one.restUntil = this.clock.now() + REST_MS;
      this.logger.warn('broadcast moves were not judged', { error: error instanceof Error ? error.message : String(error) });
    }
    one.workedAt = this.clock.now();
  }
}

/** The judged moves that still stand: an arbiter may take one back. */
function known({ done, game }: Followed): GameReviewOutcome['moves'] {
  const moves = done?.moves ?? [], changed = moves.findIndex(({ move }, i) => game.moves[i]?.uci !== move);
  return changed < 0 ? moves : moves.slice(0, changed);
}
