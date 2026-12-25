import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CHESS960_POSITIONS, type Variant } from '@chess-platform/core';
import { Game, type GameEndedEvent, type GameEvent, type TimeControl } from '@chess-platform/game';
import type { EventStore } from '@chess-platform/persistence';
import { ConcurrencyError, projectGameStream } from '@chess-platform/persistence';
import type { Clock } from '../ports/clock';
import { DEFAULT_NO_SHOW_DEADLINES, type NoShowDeadlines } from '../config';
import type { GameLauncher, LaunchInput, LaunchResult } from './launcher';
import { tournamentOutcome } from './reporter';

/**
 * Production tournament launcher backed by the shared durable game event log.
 * The game id is a SHA-256 digest of the launch identity, so every API replica
 * converges on the same id even before either process has written anything.
 */
export class DurableGameLauncher implements GameLauncher {
  constructor(
    private readonly events: EventStore,
    private readonly clock: Clock,
    /** The no-show deadline recorded on every game this launches (ADR-0148). */
    private readonly noShow: NoShowDeadlines = DEFAULT_NO_SHOW_DEADLINES,
    private readonly inheritVacations=false,
  ) {}

  roundAttemptForGame(input: LaunchInput, gameId: string): number | undefined {
    for (let probe = 0; probe < MAX_SLOT_PROBES; probe += 1) {
      const attempt = input.attempt + probe;
      for (const committedRoundPairing of [false, true]) {
        if (launchGameId({ ...input, attempt, committedRoundPairing }) === gameId) return attempt;
      }
    }
    return undefined;
  }

  /**
   * Launch this pairing's game, or return it if it already exists.
   *
   * The launch identity names a pairing slot, not who plays in it. Two operations racing from one
   * tournament version can pair the same slot differently, and an operation that created a game but
   * lost its version CAS leaves that game unlinked in the slot; its retry may then pair the slot
   * differently again. So a slot holding another pairing's game is never linked under these players
   * (the tournament and the event log would disagree about who played) and never refused either (the
   * pairing would be wedged forever). The launch moves on to the next attempt of the same slot, as
   * it does past a game that has already ended.
   * Every replica walks the same sequence, so they still converge on one game per pairing, and the
   * tournament's version CAS still decides which link is kept. A game left unlinked by a lost race
   * is never started; the no-show deadline ends it. ADR-0152. New Arena authorizations
   * use a separate durable namespace and commit before launch (ADR-0156).
   */
  async launch(input: LaunchInput, signal?: AbortSignal): Promise<LaunchResult> {
    if (input.committedRoundPairing) {
      // Prefer an already-created committed game before inspecting legacy slots.
      for (let probe = 0; probe < MAX_SLOT_PROBES; probe += 1) {
        const attempt = input.attempt + probe;
        const gameId = launchGameId({ ...input, attempt });
        if (!(await this.events.exists(gameId, signal))) break;
        const existing = await this.existing(gameId, { ...input, attempt }, signal);
        if (existing) return { ...existing, ...(probe > 0 ? { attempt } : {}) };
      }
      const legacy = await this.recoverLegacyRound(input, signal);
      if (legacy) return legacy;
    }
    for (let probe = 0; probe < MAX_SLOT_PROBES; probe += 1) {
      signal?.throwIfAborted();
      const launched = await this.launchAt({ ...input, attempt: input.attempt + probe }, signal);
      if (launched) return input.committedRoundPairing && probe > 0
        ? { ...launched, attempt: input.attempt + probe } : launched;
    }
    throw new Error(`launch slots ${input.tournamentId}/${input.matchId}#${input.attempt}+${MAX_SLOT_PROBES} all hold other pairings' games`);
  }

  /** Recover compatible legacy games and retire unlinked speculative games first.
   * Ended nonzero legacy attempts cannot prove whether an old abandon consumed them. */
  private async recoverLegacyRound(input: LaunchInput, signal?: AbortSignal): Promise<LaunchResult | null> {
    let ambiguousEnding = false;
    for (let probe = 0; probe < MAX_SLOT_PROBES; probe += 1) {
      const attempt = input.attempt + probe;
      const legacyInput = { ...input, attempt, committedRoundPairing: false };
      const gameId = launchGameId(legacyInput);
      if (!(await this.events.exists(gameId, signal))) break;
      for (let retry = 0; retry < 3; retry += 1) {
        const existing = await this.existing(gameId, legacyInput, signal);
        if (existing) return { ...existing, ...(probe > 0 ? { attempt } : {}) };
        const stored = await this.events.load(gameId, signal);
        if (stored.some(({ event }) => event.type === 'GameEnded')) {
          const matching = await this.existing(gameId, { ...legacyInput, committedRoundPairing: true }, signal);
          if (matching) {
            // Attempt zero proves that no abandon has yet been committed for this
            // pairing. Higher legacy attempts did not store the actual probed slot,
            // so an ending there may already have been consumed by an old abandon.
            if (input.attempt === 0) return { ...matching, ...(probe > 0 ? { attempt } : {}) };
            ambiguousEnding = true;
          }
          break;
        }
        // A committed round's slot with different players/configuration is an old
        // speculative launch. Abort only while the existing game rules allow it;
        // games with both players' moves require operator repair, never forced scoring.
        const game = Game.fromEvents(stored.map(({ event }) => event));
        let events: GameEvent[];
        try {
          events = game.abort(Math.max(this.clock.now(), stored.at(-1)!.event.at)).events;
        } catch (error) {
          throw new Error('Unlinked legacy round game cannot be safely retired; operator repair required', { cause: error });
        }
        try {
          await this.events.append(gameId, stored.at(-1)!.seq, events, signal);
          break;
        } catch (error) {
          if (!(error instanceof ConcurrencyError) || retry === 2) throw error;
        }
      }
    }
    if (ambiguousEnding) throw new Error('Ambiguous ended legacy round launch; operator repair required');
    return null;
  }

  /** Create or find this pairing's game at exactly this attempt; null when another pairing holds it. */
  private async launchAt(input: LaunchInput, signal?: AbortSignal): Promise<LaunchResult | null> {
    const gameId = launchGameId(input);
    if (await this.events.exists(gameId, signal)) return this.existing(gameId, input, signal);

    const variant = input.variant as Variant;
    const { events } = Game.create({
      gameId,
      variant,
      timeControl: input.timeControl as TimeControl,
      players: { white: input.white, black: input.black },
      rated: true,
      at: this.clock.now(),
      // Daily players need never be online together. Start White's day at pairing.
      ...((input.timeControl as TimeControl).kind==='daily'?{}:{
        source:'tournament' as const,
        // An arena deals the next game at once, so nobody waits five minutes there for an empty chair.
        noShowAfterMs:input.committedArenaPairing?Math.min(this.noShow.tournamentMs,this.noShow.seekMs):this.noShow.tournamentMs
      }),
      ...(variant === 'chess960' ? { chess960StartId: launchChess960StartId(input) } : {}),
    });

    try {
      signal?.throwIfAborted();
      if(this.inheritVacations && (input.timeControl as TimeControl).kind==='daily' && this.events.appendDailyPairing){
        await this.events.appendDailyPairing(gameId,events,signal);
      }else{
        await this.events.append(gameId, -1, events, signal);
      }
    } catch (error) {
      signal?.throwIfAborted();
      // A concurrent replica may have won the deterministic-id race. Only
      // accept that failure when a game now exists durably at this id.
      if (!(await this.events.exists(gameId, signal))) throw error;
      return this.existing(gameId, input, signal);
    }
    return { gameId };
  }

  /**
   * The stored game if it is this pairing's live game, or null if the slot is not usable: another
   * pairing holds it, or the game has already ended. A pairing's game can sit past its nominal
   * attempt, so the relaunch after an abandon can land on that same aborted game; linking it again
   * would leave the pairing waiting on a game that is over. A concurrent duplicate launch of the
   * legacy round-based pairing skips ended slots. Committed round launches use a separate
   * namespace and recover the original game even if it ended before its link was saved;
   * the reporter consumes that ending after the link commits. A marked Arena pairing can
   * likewise recover a terminal outcome. An unmarked legacy ended slot cannot prove ownership.
   */
  private async existing(gameId: string, input: LaunchInput, signal?: AbortSignal): Promise<LaunchResult | null> {
    const stored = await this.events.load(gameId, signal);
    if (stored.length === 0) return null;
    const projection = projectGameStream(gameId, stored);
    const ending = projection.result !== null ? (stored[stored.length - 1]!.event as GameEndedEvent) : null;
    if (!input.committedArenaPairing && !input.committedRoundPairing && ending) return null;
    const created = stored[0]?.event;
    const same = created?.type === 'GameCreated'
      && created.players.white === input.white
      && created.players.black === input.black
      && created.variant === input.variant
      // Key order is not compared: PostgreSQL stores the payload as JSONB, which reorders keys.
      && isDeepStrictEqual(created.timeControl, input.timeControl);
    if (!same) return null;
    if (ending && input.committedArenaPairing && !input.arenaLaunchNamespace) {
      throw new Error('Ambiguous ended legacy Arena launch; operator repair required');
    }
    if (ending?.type === 'GameEnded') return { gameId, terminalOutcome: tournamentOutcome(ending), noShow: ending.termination === 'no_show' };
    return { gameId };
  }
}

/**
 * How many consecutive attempts of one slot a launch walks past. Each occupied attempt is a lost
 * race whose game was left unlinked, so eight in a row does not happen in practice; failing after
 * them leaves the operation to its caller's retry instead of looping.
 */
const MAX_SLOT_PROBES = 8;

/** SHA-256 of the launch identity. Both the game id and the Chess960 start position derive from it. */
function launchDigest(input: LaunchInput): Buffer {
  // Keep unmarked legacy launches byte-compatible with the three-element identity.
  const namespace = input.committedRoundPairing ? 'round-committed-v1' : input.arenaLaunchNamespace;
  const identity = JSON.stringify(namespace
    ? [input.tournamentId, input.matchId, input.attempt, namespace]
    : [input.tournamentId, input.matchId, input.attempt]);
  return createHash('sha256').update(identity).digest();
}

/**
 * The game id for a tournament pairing, derived from its identity rather than generated.
 *
 * Every API replica computes the same id for the same `(tournamentId, matchId, attempt)` before any
 * of them has written anything, which is what lets them race to append and have the losers accept the
 * winner's row. `attempt` is part of the identity so a relaunched pairing gets a fresh game rather
 * than resolving to the abandoned one.
 *
 * Shaped as a UUID because the schema's id columns are `UUID`; the digest is SHA-256 rather than the
 * SHA-1 a real v5 uuid would use, with the variant and version nibbles forced so the representation
 * still parses.
 */
export function launchGameId(input: LaunchInput): string {
  const bytes = launchDigest(input).subarray(0, 16);
  // RFC 4122 variant + version-5-style marker. The digest is SHA-256 rather
  // than SHA-1, but the UUID representation remains accepted by the existing
  // UUID Postgres schema and deterministic across replicas.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The Chess960 starting-position id for a tournament pairing, derived from the launch identity
 * rather than drawn.
 *
 * **This launcher must not use the CSPRNG selector the other creation paths use.** Its whole design
 * is that every replica computes the same `gameId` and races to append, with the losers accepting the
 * winner's row (`if (!(await this.events.exists(gameId))) throw error`). A random draw would mean
 * each replica built a *different* `GameCreated` for the same id: the store would keep one, and the
 * others would return success for a game whose start position they had not agreed on. Deriving the
 * position from the same identity that already fixes the id removes the disagreement rather than
 * papering over it — every replica constructs the byte-identical event, so which one wins the append
 * stops being a question.
 *
 * It is also reproducible, which is what makes a crashed-and-relaunched pairing resume the same game
 * instead of a differently-shuffled one.
 *
 * Bytes 16..31 (the half `launchGameId` does not use) read as a 128-bit integer, modulo 960. Taking a
 * modulus biases the draw towards low ids by at most 2^-118 — not a rounding-error argument but a
 * quantity, and one far below anything 960 buckets could express. A 32-bit read would have been
 * biased by ~2^-22, which is still small but is the kind of number worth avoiding for free.
 */
export function launchChess960StartId(input: LaunchInput): number {
  const entropy = BigInt(`0x${launchDigest(input).subarray(16).toString('hex')}`);
  return Number(entropy % BigInt(CHESS960_POSITIONS));
}
