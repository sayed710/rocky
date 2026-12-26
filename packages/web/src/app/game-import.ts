import type { Variant } from '@chess-platform/core';

export const IMPORT_SITES = ['chess.com', 'lichess'] as const;
export type ImportSite = (typeof IMPORT_SITES)[number];
export interface OutsideGame {
  readonly pgn: string;
  readonly playerColor: 'white' | 'black';
  readonly opponent: string;
  readonly rating: number | null;
  readonly result: 'won' | 'lost' | 'draw';
  readonly moves: number;
  /** Milliseconds since 1970. */
  readonly endedAt: number;
}
export interface OutsidePage { readonly games: readonly OutsideGame[]; readonly older: (() => Promise<OutsidePage>) | null }

export class ImportError extends Error {
  constructor(readonly reason: 'missing' | 'busy' | 'offline') { super(reason); }
}

const PAGE = 30;
const TIMEOUT_MS = 20_000;
const EMPTY_MONTHS = 5;
// What each site calls the games we can replay. Everything else (bughouse, antichess…) is left out of the list.
const CHESSCOM_RULES: Readonly<Record<string, Variant>> = {
  chess: 'standard', chess960: 'chess960', kingofthehill: 'kingofthehill', threecheck: 'threecheck', crazyhouse: 'crazyhouse',
};
const LICHESS_VARIANTS: ReadonlySet<string> = new Set(
  ['standard', 'fromPosition', 'chess960', 'kingOfTheHill', 'threeCheck', 'crazyhouse', 'atomic', 'horde', 'racingKings']);

interface LichessPlayer { readonly user?: { readonly id?: string; readonly name?: string }; readonly rating?: number; readonly aiLevel?: number }
interface LichessGame { readonly variant?: string; readonly createdAt: number; readonly lastMoveAt?: number; readonly pgn?: string;
  readonly winner?: string; readonly players?: { readonly white?: LichessPlayer; readonly black?: LichessPlayer } }
interface ChesscomPlayer { readonly username?: string; readonly rating?: number; readonly result?: string }
interface ChesscomGame { readonly pgn?: string; readonly rules?: string; readonly end_time?: number;
  readonly white?: ChesscomPlayer; readonly black?: ChesscomPlayer }

/** A name as typed, or the address of a profile. Empty when it cannot be anyone's name. */
export function accountName(typed: string): string {
  const name = typed.trim().replace(/[/?#]+$/, '').split('/').at(-1)!.replace(/^@/, '');
  return /^[\w-]{2,40}$/.test(name) ? name : '';
}

export async function ask(url: string, accept: string): Promise<string> {
  let response: Response, body: string;
  try {
    response = await fetch(url, { headers: { Accept: accept }, credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await response.text();
  } catch { throw new ImportError('offline'); }
  if (response.ok) return body;
  throw new ImportError(response.status === 404 ? 'missing' : response.status === 429 ? 'busy' : 'offline');
}

function gameOf(pgn: unknown, playerColor: 'white' | 'black', opponent: string, rating: unknown, endedAt: number): OutsideGame[] {
  if (typeof pgn !== 'string') return [];
  const result = /^\[Result "(1-0|0-1|1\/2-1\/2)"\]/m.exec(pgn)?.[1];
  // From the first number to the last: a game may begin from a position with its own move count.
  const numbers = [...pgn.replace(/^\[.*$/gm, '').replace(/\{[^}]*\}/g, '').matchAll(/(\d+)\.+\s/g)].map((found) => Number(found[1]));
  const moves = numbers.length ? numbers.at(-1)! - numbers[0]! + 1 : 0;
  if (!result || !moves) return [];
  return [{
    pgn, playerColor, opponent, moves, endedAt, rating: typeof rating === 'number' ? rating : null,
    result: result === '1/2-1/2' ? 'draw' : (result === '1-0') === (playerColor === 'white') ? 'won' : 'lost',
  }];
}

async function lichess(name: string, size: number, until?: number): Promise<OutsidePage> {
  const query = new URLSearchParams({ max: String(size), pgnInJson: 'true', clocks: 'false', evals: 'false', ...(until ? { until: String(until) } : {}) });
  const text = await ask(`https://lichess.org/api/games/user/${encodeURIComponent(name)}?${query}`, 'application/x-ndjson');
  const found = text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LichessGame);
  const last = found.at(-1);
  return {
    games: found.flatMap((game) => {
      if (!LICHESS_VARIANTS.has(game.variant ?? '')) return [];
      const { white, black } = game.players ?? {};
      const playerColor = white?.user?.id === name.toLowerCase() ? 'white' : 'black';
      const other = playerColor === 'white' ? black : white;
      return gameOf(game.pgn, playerColor, other?.user?.name ?? (other?.aiLevel ? `Stockfish ${other.aiLevel}` : '?'), other?.rating, game.lastMoveAt ?? game.createdAt);
    }),
    older: last && found.length === size ? () => lichess(name, size, last.createdAt - 1) : null,
  };
}

const chunk = (games: readonly OutsideGame[], after: OutsidePage['older']): OutsidePage => ({
  games: games.slice(0, PAGE), older: games.length > PAGE ? () => Promise.resolve(chunk(games.slice(PAGE), after)) : after,
});

/**
 * Chess.com keeps one list a month. `months` is what is left to read, the newest last. Months with nothing we can
 * replay are passed over, a few at a time so that one press never walks through a whole career.
 */
async function chesscom(name: string, months: readonly string[], skips = EMPTY_MONTHS): Promise<OutsidePage> {
  const month = months.at(-1);
  if (!month) return { games: [], older: null };
  const rest = months.slice(0, -1);
  const { games = [] } = JSON.parse(await ask(`https://api.chess.com/pub/player/${name}/games/${month}`, 'application/json')) as { games?: ChesscomGame[] };
  const found = games.flatMap((game) => {
    const variant = CHESSCOM_RULES[game.rules ?? ''];
    if (!variant || typeof game.pgn !== 'string') return [];
    const playerColor = game.white?.username?.toLowerCase() === name ? 'white' : 'black';
    const other = playerColor === 'white' ? game.black : game.white;
    // Its own names for the variants ("3 Check") are not the usual ones.
    const pgn = variant === 'standard' ? game.pgn : `[Variant "${variant}"]\n${game.pgn.replace(/^\[Variant "[^"]*"\]\s*/m, '')}`;
    return gameOf(pgn, playerColor, other?.username ?? '?', other?.rating, (game.end_time ?? 0) * 1000);
  }).reverse();
  return found.length || !rest.length || !skips ? chunk(found, rest.length ? () => chesscom(name, rest) : null) : chesscom(name, rest, skips - 1);
}

/**
 * A player's finished games from another site, newest first. The browser asks that site directly: its lists are
 * public, need no password, and nothing passes through our server. `size` is how many a page of Lichess has.
 */
export async function outsideGames(site: ImportSite, name: string, size = PAGE): Promise<OutsidePage> {
  try {
    if (site === 'lichess') return await lichess(name, size);
    const player = encodeURIComponent(name.toLowerCase());
    const { archives = [] } = JSON.parse(await ask(`https://api.chess.com/pub/player/${player}/games/archives`, 'application/json')) as { archives?: unknown[] };
    const months = archives.flatMap((url) => /\/(\d{4}\/\d{2})$/.exec(String(url))?.[1] ?? []);
    return await chesscom(player, months);
  } catch (error) {
    // An answer we cannot read is no answer.
    throw error instanceof ImportError ? error : new ImportError('offline');
  }
}
