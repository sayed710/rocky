/** Tournaments played on real boards, followed move by move from the organisers' own boards (ADR-0200). */
import { HttpError } from '../http/errors.js';
import type { Clock } from '../ports/clock.js';
import type { Logger } from '../ports/logger.js';
import { BoardCloud, CloudMissing, type CloudGame, type CloudPairing, type CloudPlayer, type CloudTournament, type GameResult } from './board-cloud.js';
import { findTournaments, ORGANISER_PAGES } from './organisers.js';

export interface BroadcastEvent { readonly id: string; readonly name: string; readonly place: string; readonly country: string; readonly pace: string; /** Where the organiser announced it. */ readonly page: string | null }
export interface BroadcastRound { readonly id: string; readonly number: number; readonly state: 'live' | 'soon' | 'over'; /** When its first move was made, or the day it is for. */ readonly startsAt: number | null; readonly boards: number }
export interface BroadcastEntry { readonly event: BroadcastEvent; readonly round: BroadcastRound }
export interface BroadcastPlayer extends CloudPlayer { readonly clockMs: number | null }
export interface BroadcastGame {
  readonly id: string;
  readonly white: BroadcastPlayer;
  readonly black: BroadcastPlayer;
  readonly fen: string;
  readonly lastMove: string | null;
  readonly result: GameResult | null;
  /** Nothing more will come: it ended, or its boards were switched off before it did. */
  readonly over: boolean;
  /** How long the player to move had been thinking when this was answered. */
  readonly thinkingMs: number;
}
export interface BroadcastRoundPage extends BroadcastEntry { readonly rounds: readonly BroadcastRound[]; readonly games: readonly BroadcastGame[] }
export interface FollowedGame { readonly key: string; readonly page: BroadcastRoundPage; readonly shown: BroadcastGame; readonly game: CloudGame }

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** Organisers' websites are asked for new tournaments this often. */
const SEARCH_MS = 30 * MINUTE;
/** One that did not answer is asked again sooner. */
const SILENT_MS = 2 * MINUTE;
/** Boards left switched on say "live" for years, so a round is live only this long after its first move. */
const FRESH_MS = 30 * HOUR;
/** A league goes on for months between two rounds. */
const SEASON_MS = 60 * DAY;
const LIVE_ROUND_MS = 8_000;
/** Moves are still corrected by hand after a game: until its round is a day old, a stopped board is read again this often. */
const STOPPED_MS = 15 * MINUTE;
const AT_ONCE = 12;
const KEPT_ROUNDS = 100;
const ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-([1-9]\d?))?$/;
const NO_GAME: CloudGame = { live: false, result: null, startedAt: null, startFen: '', fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', moves: [], clock: null };

interface Known { readonly entry: BroadcastEntry | null; readonly tournament: CloudTournament | null; readonly at: number; readonly again: number }
interface ReadGame { readonly game: CloudGame; readonly readAt: number }
interface KeptRound { readonly date: number | null; readonly pairings: readonly CloudPairing[]; readonly games: readonly ReadGame[]; readonly at: number; readonly state: BroadcastRound['state'] }

/** Do `work` for every one, a few at a time. */
async function eachOf<T, R>(all: readonly T[], work: (one: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, all.length) }, async () => {
    while (next < all.length) { const i = next++; done[i] = await work(all[i]!); }
  }));
  return done;
}

export class BroadcastService {
  private readonly cloud: BoardCloud;
  private pages = new Map<string, string>();
  private readonly known = new Map<string, Known>();
  private readonly looking = new Map<string, Promise<Known>>();
  private readonly rounds = new Map<string, { readonly value: KeptRound | null; readonly loading: Promise<KeptRound> | null }>();
  private searchAt = 0;
  private silent: readonly string[] = [];
  private silentAt = 0;
  private updating: Promise<void> | null = null;

  constructor(private readonly clock: Clock, private readonly logger: Logger, private readonly fetcher: typeof fetch = fetch) {
    this.cloud = new BoardCloud(fetcher);
  }

  /** Every tournament that was found: played now first, then what comes, then the finished ones, the newest first. */
  async all(): Promise<readonly BroadcastEntry[]> {
    const update = this.update();
    // Only the first visitor after a start waits; everybody else gets what is known while it is being renewed.
    if (![...this.known.values()].some(({ entry }) => entry)) await update;
    const order = { live: 0, soon: 1, over: 2 } as const, when = ({ round }: BroadcastEntry): number => round.startsAt ?? 0;
    return [...this.known.keys()].filter((id) => this.pages.has(id)).flatMap((id) => this.known.get(id)?.entry ?? [])
      .sort((a, b) => order[a.round.state] - order[b.round.state]
        || (a.round.state === 'live' ? b.round.boards - a.round.boards : a.round.state === 'soon' ? when(a) - when(b) : when(b) - when(a)));
  }

  private update(): Promise<void> {
    this.updating ??= this.renew().catch((error: unknown) => {
      this.logger.warn('tournament broadcasts were not renewed', { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => { this.updating = null; });
    return this.updating;
  }
  private async renew(): Promise<void> {
    const now = this.clock.now();
    const everybody = now >= this.searchAt;
    if (everybody || (this.silent.length && now >= this.silentAt)) {
      const { found, silent } = await findTournaments(this.fetcher, everybody ? ORGANISER_PAGES : this.silent);
      // An organiser whose website is down today does not take his tournaments away.
      this.pages = new Map([...this.pages, ...found]);
      if (everybody) this.searchAt = now + SEARCH_MS;
      this.silent = silent;
      this.silentAt = now + SILENT_MS;
    }
    await eachOf([...this.pages.keys()].filter((id) => now >= (this.known.get(id)?.again ?? 0)), (id) => this.look(id).catch(() => null));
  }

  /** What there is to say about one tournament, and when to ask again. Whoever asks meanwhile waits for the same answer. */
  private look(id: string): Promise<Known> {
    let looking = this.looking.get(id);
    if (!looking) this.looking.set(id, looking = this.lookNow(id).finally(() => { this.looking.delete(id); }));
    return looking;
  }
  private async lookNow(id: string): Promise<Known> {
    const now = this.clock.now();
    let entry: BroadcastEntry | null = null, tournament: CloudTournament | null = null, again = now + DAY;
    try {
      tournament = await this.cloud.tournament(id);
      const { rounds } = tournament;
      const newest = (which: 'live' | 'boards'): number => rounds.reduce((found, round, i) => (round[which] > 0 ? i + 1 : found), 0);
      const played = newest('live'), last = newest('boards');
      if (last > 0) {
        let round = await this.about(id, tournament, last);
        if (played > 0 && played !== last && round.state !== 'live') {
          const other = await this.about(id, tournament, played);
          if (other.state === 'live') round = other;
        }
        if (round.startsAt !== null) entry = { event: this.eventOf(id, tournament), round };
        const age = round.startsAt === null ? null : now - round.startsAt;
        // Without a date nobody knows when it begins, only whether its boards are on.
        again = now + (age === null ? (played > 0 ? 5 * MINUTE : HOUR) : round.state === 'live' || age < 2 * DAY ? MINUTE : age < SEASON_MS ? 5 * MINUTE : DAY);
      }
    } catch (error) {
      const before = this.known.get(id);
      if (!(error instanceof CloudMissing)) {
        this.remember(id, before ? { ...before, again: now + MINUTE } : { entry, tournament, at: 0, again: now + 5 * MINUTE });
        throw error;
      }
    }
    const known = { entry, tournament, at: now, again };
    this.remember(id, known);
    return known;
  }
  /** Anybody can ask about any id, so only the announced ones are sure of their place. */
  private remember(id: string, known: Known): void {
    this.known.delete(id);
    this.known.set(id, known);
    if (this.known.size > this.pages.size + KEPT_ROUNDS) for (const old of this.known.keys()) if (!this.pages.has(old)) { this.known.delete(old); break; }
  }
  private eventOf(id: string, { name, place, country, pace }: CloudTournament): BroadcastEvent {
    return { id, name: name || place || 'Chess', place, country, pace, page: this.pages.get(id) ?? null };
  }
  /** Dates written by hand are often missing, so the first move of a game says when a round was played. */
  private async about(id: string, { rounds }: CloudTournament, number: number): Promise<BroadcastRound> {
    const { date, pairings } = await this.cloud.round(id, number), { boards, live } = rounds[number - 1]!;
    // Some players are late: a board that is on, or has a result, says more than one that stands still.
    const said = pairings.slice(0, boards).map((pairing, i) => ({ board: i + 1, silent: pairing.live ? 0 : pairing.result ? 1 : 2 })).sort((a, b) => a.silent - b.silent);
    let startsAt: number | null = null, played = pairings.some(({ result }) => result);
    for (const { board } of said.slice(0, 3)) {
      const { startedAt, moves } = await this.cloud.game(id, number, board).catch(() => NO_GAME);
      played ||= moves.length > 0;
      if ((startsAt = startedAt) !== null) break;
    }
    const state = this.stateOf(live > 0, startsAt, date, played);
    return { id: `${id}-${number}`, number, state, startsAt: startsAt ?? date, boards };
  }
  private stateOf(live: boolean, startedAt: number | null, date: number | null, played: boolean): BroadcastRound['state'] {
    const now = this.clock.now(), age = now - (startedAt ?? date ?? 0);
    if (live && age < FRESH_MS) return 'live';
    return startedAt === null && !played && (date === null || now < date + DAY) ? 'soon' : 'over';
  }

  /** One round with all its boards. `address` is a tournament, or a tournament and the number of a round. */
  async round(address: string): Promise<BroadcastRoundPage> {
    return (await this.read(address)).page;
  }
  async game(address: string, gameId: string): Promise<FollowedGame> {
    const { page, kept } = await this.read(address), at = page.games.findIndex(({ id }) => id === gameId);
    if (at < 0) throw HttpError.notFound('no such game');
    return { key: `${page.round.id}/${gameId}`, page, shown: page.games[at]!, game: kept.games[at]!.game };
  }

  private async read(address: string): Promise<{ readonly page: BroadcastRoundPage; readonly kept: KeptRound }> {
    const [, id, asked] = ID.exec(address) ?? [];
    if (!id) throw HttpError.notFound('no such broadcast');
    try {
      const now = this.clock.now(), before = this.known.get(id);
      const known = before?.tournament && now - before.at < MINUTE ? before : await this.look(id);
      const { tournament } = known;
      if (!tournament) throw new CloudMissing(id);
      const number = asked ? Number(asked) : known.entry?.round.number ?? 1;
      if (!tournament.rounds[number - 1]?.boards) throw new CloudMissing(address);
      const kept = await this.boards(id, number);
      const started = kept.games.map(({ game }) => game.startedAt).filter((at): at is number => at !== null);
      const round: BroadcastRound = { id: `${id}-${number}`, number, state: kept.state, startsAt: started.length ? Math.min(...started) : kept.date, boards: kept.pairings.length };
      const rounds = tournament.rounds.flatMap(({ boards }, i): BroadcastRound[] => {
        if (!boards) return [];
        if (i + 1 === number) return [round];
        const newest = known.entry?.round;
        return [newest?.number === i + 1 ? newest : { id: `${id}-${i + 1}`, number: i + 1, state: newest && i + 1 > newest.number ? 'soon' : 'over', startsAt: null, boards }];
      });
      return { kept, page: { event: this.eventOf(id, tournament), round, rounds, games: kept.games.map(({ game }, i) => this.show(game, kept.pairings[i]!, i, kept.state)) } };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof CloudMissing) throw HttpError.notFound('no such broadcast');
      this.logger.warn('tournament boards did not answer', { error: error instanceof Error ? error.message : String(error) });
      throw HttpError.unavailable('the tournament boards did not answer');
    }
  }

  private show(game: CloudGame, { white, black, result: written }: CloudPairing, i: number, state: BroadcastRound['state']): BroadcastGame {
    const result = written ?? game.result, over = result !== null || state === 'over', { clock, moves } = game;
    const left = (side: 'w' | 'b'): number | null => (clock && !over ? clock[side] : moves.filter(({ by }) => by === side).at(-1)?.clockMs ?? null);
    return {
      id: String(i + 1), white: { ...white, clockMs: left('w') }, black: { ...black, clockMs: left('b') }, fen: game.fen, lastMove: moves.at(-1)?.uci ?? null, result, over,
      thinkingMs: clock && !over ? Math.max(0, this.clock.now() - clock.at) : 0,
    };
  }

  /** The boards of a round, asked for once however many people look at them. */
  private boards(id: string, number: number): Promise<KeptRound> {
    const key = `${id}-${number}`, held = this.rounds.get(key);
    if (held?.loading) return held.loading;
    const value = held?.value ?? null;
    if (value && this.clock.now() - value.at < (value.state === 'live' ? LIVE_ROUND_MS : value.state === 'soon' ? MINUTE : 10 * MINUTE)) return Promise.resolve(value);
    const loading = this.load(id, number, value).then(
      (loaded) => { this.keep(key, { value: loaded, loading: null }); return loaded; },
      (error: unknown) => {
        this.keep(key, { value, loading: null });
        // A moment without an answer is no reason to take the boards away.
        if (value && !(error instanceof CloudMissing)) return value;
        throw error;
      });
    this.keep(key, { value, loading });
    return loading;
  }
  private keep(key: string, held: { readonly value: KeptRound | null; readonly loading: Promise<KeptRound> | null }): void {
    this.rounds.delete(key);
    this.rounds.set(key, held);
    for (const [oldest, { loading }] of this.rounds) {
      if (this.rounds.size <= KEPT_ROUNDS) break;
      if (!loading) this.rounds.delete(oldest);
    }
  }
  private async load(id: string, number: number, before: KeptRound | null): Promise<KeptRound> {
    const { date, pairings } = await this.cloud.round(id, number);
    const boards = pairings.map((pairing, i) => ({ pairing, i, last: before?.games[i], was: before?.pairings[i] }));
    const now = this.clock.now();
    const settled = ({ game, readAt }: ReadGame): boolean => game !== NO_GAME && !game.live && (now - readAt < STOPPED_MS || now - (game.startedAt ?? 0) > FRESH_MS);
    // Only the boards that can have changed are asked about again.
    const games = await eachOf(boards, async ({ pairing, i, last, was }): Promise<ReadGame> => {
      if (last && settled(last) && !pairing.live && was?.result === pairing.result) return last;
      try { return { game: await this.cloud.game(id, number, i + 1), readAt: now }; } catch (error) {
        if (error instanceof CloudMissing) return { game: NO_GAME, readAt: now };
        if (last) return last;
        throw error;
      }
    });
    const started = games.map(({ game }) => game.startedAt).filter((at): at is number => at !== null);
    const live = pairings.some((pairing) => pairing.live) || games.some(({ game }) => game.live);
    return { date, pairings, games, at: this.clock.now(), state: this.stateOf(live, started.length ? Math.min(...started) : null, date, pairings.some(({ result }) => result) || games.some(({ game }) => game.moves.length > 0)) };
  }
}

/** The game as a PGN file, with the clocks. */
export function broadcastPgn({ page: { event, round }, shown: { white, black, result }, game }: FollowedGame): string {
  const say = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const two = (n: number): string => String(n).padStart(2, '0');
  const told = (name: string, ms: number | null): string => {
    if (ms === null) return '';
    const seconds = Math.round(ms / 1000);
    return `[%${name} ${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}]`;
  };
  const date = round.startsAt === null ? '????.??.??' : new Date(round.startsAt).toISOString().slice(0, 10).replaceAll('-', '.');
  const usual = !game.startFen || game.startFen === NO_GAME.fen;
  const tags: [string, string][] = [['Event', event.name], ['Site', event.place || '?'], ['Date', date], ['Round', String(round.number)], ['White', white.name], ['Black', black.name], ['Result', result ?? '*'],
    ...(white.title ? [['WhiteTitle', white.title] as [string, string]] : []), ...(black.title ? [['BlackTitle', black.title] as [string, string]] : []),
    ...(usual ? [] : [['Variant', 'Chess960'], ['SetUp', '1'], ['FEN', game.startFen]] as [string, string][])];
  const moves = game.moves.map(({ san, by, clockMs, spentMs, fenBefore }, i) => {
    const number = by === 'w' ? `${fenBefore.split(' ').at(-1)}. ` : i === 0 ? `${fenBefore.split(' ').at(-1)}... ` : '';
    const times = told('clk', clockMs) + told('emt', spentMs);
    return number + san + (times && ` {${times}}`);
  });
  return `${tags.map(([name, value]) => `[${name} "${say(value)}"]`).join('\n')}\n\n${[...moves, result ?? '*'].join(' ')}\n`;
}
