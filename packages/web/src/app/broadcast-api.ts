/** Real tournaments, move by move, from the open broadcast API of Lichess (ADR-0194). The browser asks it directly. */
import { ask, ImportError } from './game-import.js';

export interface BroadcastEvent {
  readonly id: string;
  readonly name: string;
  /** The website's own importance of the event, 5 for the greatest. */
  readonly tier: number;
  readonly place: string;
  readonly pace: string;
  readonly format: string;
  /** The organisers' table, which also counts boards that are not broadcast. */
  readonly table: string | null;
}
export interface BroadcastRound { readonly id: string; readonly name: string; readonly state: 'live' | 'soon' | 'over'; readonly startsAt: number | null }
export interface BroadcastEntry { readonly event: BroadcastEvent; readonly round: BroadcastRound }
export interface BroadcastPlayer { readonly name: string; readonly title: string; readonly rating: number | null; readonly country: string; readonly clockMs: number | null }
export interface BroadcastGame {
  readonly id: string;
  readonly white: BroadcastPlayer;
  readonly black: BroadcastPlayer;
  readonly fen: string;
  readonly lastMove: string | null;
  /** Null while it is being played. */
  readonly result: '1-0' | '0-1' | '1/2-1/2' | null;
  /** How long the player to move had been thinking when Lichess answered. */
  readonly thinkingMs: number;
}
export interface RoundPage extends BroadcastEntry {
  readonly games: readonly BroadcastGame[];
  /** The other sections of the same event, such as Open and Women; this one among them. */
  readonly sections: readonly { readonly id: string; readonly name: string }[];
}
export interface EventPage { readonly rounds: readonly BroadcastRound[]; readonly openRound: string | null }
export interface Listing { readonly entries: readonly BroadcastEntry[]; readonly next: number | null }

const API = 'https://lichess.org/api';
export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const PLACEMENT = /^(?:[1-8pnbrqkPNBRQK]+\/){7}[1-8pnbrqkPNBRQK]+ [wb] /;
/** What Lichess calls an event, a round or a game. */
export const isBroadcastId = (text: string): boolean => /^[A-Za-z0-9]{8}$/.test(text);
export const broadcastPath = (roundId: string, gameId = ''): string => `/broadcasts/${roundId}${gameId && `/${gameId}`}`;

type Raw = Readonly<Record<string, unknown>>;
const raw = (value: unknown): Raw => (value && typeof value === 'object' ? value as Raw : {});
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const webAddress = (value: unknown): string | null => (/^https?:\/\//i.test(text(value)) ? text(value) : null);

function eventOf(value: unknown): BroadcastEvent {
  const tour = raw(value), info = raw(tour['info']);
  return { id: text(tour['id']), name: text(tour['name']), tier: number(tour['tier']) ?? 0, place: text(info['location']), pace: text(info['tc']), format: text(info['format']), table: webAddress(info['standings']) };
}
function roundOf(value: unknown): BroadcastRound {
  const round = raw(value);
  return { id: text(round['id']), name: text(round['name']), startsAt: number(round['startsAt']), state: round['finished'] ? 'over' : round['ongoing'] ? 'live' : 'soon' };
}
function entriesOf(value: unknown): BroadcastEntry[] {
  return list(value).map((one) => ({ event: eventOf(raw(one)['tour']), round: roundOf(raw(one)['round']) }))
    .filter(({ event, round }) => event.name && isBroadcastId(round.id));
}
function playerOf(value: unknown): BroadcastPlayer {
  const player = raw(value), clock = number(player['clock']);
  return { name: text(player['name']) || '?', title: text(player['title']), rating: number(player['rating']), country: text(player['fed']), clockMs: clock === null ? null : clock * 10 };
}
function gamesOf(value: unknown): BroadcastGame[] {
  return list(value).flatMap((one) => {
    const game = raw(one), [white, black] = list(game['players']);
    const id = text(game['id']), fen = text(game['fen']) || START_FEN, last = text(game['lastMove']);
    if (!isBroadcastId(id) || !PLACEMENT.test(fen)) return [];
    const status = text(game['status']).replaceAll('½', '1/2');
    return [{
      id, fen, white: playerOf(white), black: playerOf(black), lastMove: /^[a-h][1-8][a-h][1-8]/.test(last) ? last : null,
      result: status === '1-0' || status === '0-1' || status === '1/2-1/2' ? status : null, thinkingMs: (number(game['thinkTime']) ?? 0) * 1000,
    }];
  });
}

async function json(path: string): Promise<Raw> {
  const body = await ask(API + path, 'application/json');
  try { return raw(JSON.parse(body)); } catch { throw new ImportError('offline'); }
}

/** What is on now and what comes next, the greatest events first, with the first page of finished ones. */
export async function broadcastsNow(): Promise<{ readonly live: readonly BroadcastEntry[]; readonly soon: readonly BroadcastEntry[]; readonly over: Listing }> {
  const answer = await json('/broadcast/top?page=1');
  const open = [...entriesOf(answer['active']), ...entriesOf(answer['upcoming'])];
  return {
    live: open.filter(({ round }) => round.state === 'live'),
    soon: open.filter(({ round }) => round.state === 'soon' && round.startsAt !== null).sort((a, b) => a.round.startsAt! - b.round.startsAt!),
    over: listing(answer['past']),
  };
}
function listing(value: unknown): Listing {
  const page = raw(value);
  return { entries: entriesOf(page['currentPageResults']), next: number(page['nextPage']) };
}
export const pastBroadcasts = async (page: number): Promise<Listing> => listing((await json(`/broadcast/top?page=${page}`))['past']);
export const findBroadcasts = async (words: string): Promise<Listing> => listing(await json(`/broadcast/search?q=${encodeURIComponent(words)}`));

export async function roundPage(roundId: string): Promise<RoundPage> {
  const answer = await json(`/broadcast/-/-/${roundId}`);
  const sections = list(raw(answer['group'])['tours']).map((tour) => ({ id: text(raw(tour)['id']), name: text(raw(tour)['name']) })).filter(({ id }) => isBroadcastId(id));
  return { event: eventOf(answer['tour']), round: roundOf(answer['round']), games: gamesOf(answer['games']), sections };
}
export async function eventPage(eventId: string): Promise<EventPage> {
  const answer = await json(`/broadcast/${eventId}`);
  const open = text(answer['defaultRoundId']);
  return { rounds: list(answer['rounds']).map(roundOf).filter(({ id }) => isBroadcastId(id)), openRound: isBroadcastId(open) ? open : null };
}
export const gamePgn = (roundId: string, gameId: string): Promise<string> => ask(`${API}/study/${roundId}/${gameId}.pgn`, 'application/x-chess-pgn');

export interface Standing { readonly player: BroadcastPlayer; readonly points: number; readonly played: number }

/** Points over the games given: one for a win, half for a draw. Unfinished games count for nobody. */
export function standings(games: readonly BroadcastGame[]): Standing[] {
  const table = new Map<string, Standing>();
  for (const { white, black, result } of games) {
    if (!result) continue;
    for (const [player, points] of [[white, result === '1-0' ? 1 : result === '0-1' ? 0 : 0.5], [black, result === '0-1' ? 1 : result === '1-0' ? 0 : 0.5]] as const) {
      if (player.name === '?') continue;
      const before = table.get(player.name);
      table.set(player.name, { player, points: (before?.points ?? 0) + points, played: (before?.played ?? 0) + 1 });
    }
  }
  return [...table.values()].sort((a, b) => b.points - a.points || a.played - b.played || (b.player.rating ?? 0) - (a.player.rating ?? 0));
}

const LIVE_MS = 10_000;
const QUIET_MS = 60_000;

/** Ask about a round again and again while it is worth it: often while it is played, now and then before it, never after it. */
export function followRound(win: Window, roundId: string, heard: (page: RoundPage) => void, failed: (error: unknown) => void): () => void {
  let timer = 0, stopped = false, over = false, asking = false;
  async function look(): Promise<void> {
    win.clearTimeout(timer);
    if (stopped || over || asking || win.document.visibilityState === 'hidden') return;
    asking = true;
    let wait = QUIET_MS;
    try {
      const page = await roundPage(roundId);
      if (stopped) return;
      over = page.round.state === 'over';
      if (page.round.state === 'live') wait = LIVE_MS;
      heard(page);
    } catch (error) {
      if (stopped) return;
      failed(error);
      if (error instanceof ImportError && error.reason === 'missing') over = true;
      else if (!(error instanceof ImportError && error.reason === 'busy')) wait = LIVE_MS;
    } finally { asking = false; }
    if (!over) timer = win.setTimeout(() => void look(), wait);
  }
  const seen = (): void => void look();
  win.document.addEventListener('visibilitychange', seen);
  void look();
  return () => {
    stopped = true;
    win.clearTimeout(timer);
    win.document.removeEventListener('visibilitychange', seen);
  };
}
