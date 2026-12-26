/** A player's finished games, from this site or another, read once into what the insights page counts. */
import type { GambitClient } from '../api/client.js';
import { outsideGames, type ImportSite } from './game-import.js';
import { lineEnd, parsePgn, type MoveNode } from './move-tree.js';

export type GameSource = 'morphy' | ImportSite;
export type Pace = 'bullet' | 'blitz' | 'rapid' | 'classical' | 'daily';
export type Ending = 'mate' | 'resign' | 'time' | 'draw' | 'other';
export interface StudiedMove { readonly uci: string; readonly san: string; /** The position it was played in, without move counters. */ readonly from: string }
export interface StudiedGame {
  readonly pgn: string;
  /** Set for games of this site. */
  readonly id: string | null;
  readonly white: boolean;
  /** For the player: 1, ½ or 0. */
  readonly score: 1 | 0.5 | 0;
  readonly opponent: string;
  readonly rating: number | null;
  readonly opponentRating: number | null;
  readonly endedAt: number;
  readonly pace: Pace;
  readonly ending: Ending;
  readonly moves: readonly StudiedMove[];
  /** The greatest lead in material the player held for a while, in pawns, and the greatest deficit. */
  readonly ahead: number;
  readonly behind: number;
  /** The move number of the player's castling. */
  readonly castled: number | null;
}

const VALUE: Readonly<Record<string, number>> = { p: 1, n: 3, b: 3, r: 5, q: 9 };
/** A lead that is gone two moves later was only half of an exchange. */
const HELD_PLIES = 4;
export const positionKey = (fen: string): string => fen.split(' ').slice(0, 4).join(' ');

/** White's material less Black's. */
export function materialOf(fen: string): number {
  let sum = 0;
  for (const letter of fen.slice(0, fen.indexOf(' '))) {
    const worth = VALUE[letter.toLowerCase()];
    if (worth) sum += letter === letter.toLowerCase() ? -worth : worth;
  }
  return sum;
}

/** From a PGN time control: the seconds of a game of forty moves. */
export function paceOf(control: string | undefined): Pace {
  if (!control || control === '-') return 'classical';
  if (control.includes('/')) return control.startsWith('1/') ? 'daily' : 'classical';
  const [base = 0, increment = 0] = control.split('+').map(Number);
  const seconds = base + 40 * increment;
  return seconds < 180 ? 'bullet' : seconds < 480 ? 'blitz' : seconds < 1500 ? 'rapid' : 'classical';
}

function endingOf(told: string, end: MoveNode, drawn: boolean): Ending {
  if (drawn) return 'draw';
  if (end.san.endsWith('#') || /checkmate/i.test(told)) return 'mate';
  if (/time/i.test(told)) return 'time';
  return /resign|^normal$/i.test(told) ? 'resign' : 'other';
}

const rated = (text: string | undefined): number | null => (Number(text) > 0 ? Number(text) : null);

/** Null when it is not an ordinary game from the usual start, or cannot be read. */
export function studyGame(pgn: string, of: { readonly white: boolean; readonly opponent: string; readonly endedAt: number; readonly id?: string; readonly pace?: Pace; readonly ending?: string }): StudiedGame | null {
  let game;
  try { game = parsePgn(pgn); } catch { return null; }
  const { root, tags } = game, result = tags['Result'];
  if (tags['FEN'] || root.position.variant !== 'standard' || !root.children.length) return null;
  if (result !== '1-0' && result !== '0-1' && result !== '1/2-1/2') return null;
  const sign = of.white ? 1 : -1, moves: StudiedMove[] = [], lead: number[] = [];
  let castled: number | null = null;
  for (let at = root.children[0]; at; at = at.children[0]) {
    moves.push({ uci: at.uci, san: at.san, from: positionKey(at.parent!.fen) });
    lead.push(sign * materialOf(at.fen));
    if (at.san.startsWith('O-O') && (at.ply % 2 === 1) === of.white) castled = Math.ceil(at.ply / 2);
  }
  let ahead = 0, behind = 0;
  for (let i = 0; i + HELD_PLIES <= lead.length; i++) {
    const held = lead.slice(i, i + HELD_PLIES);
    ahead = Math.max(ahead, Math.min(...held));
    behind = Math.max(behind, -Math.max(...held));
  }
  const [mine, theirs] = of.white ? ['WhiteElo', 'BlackElo'] : ['BlackElo', 'WhiteElo'];
  return {
    pgn, id: of.id ?? null, white: of.white, opponent: of.opponent, endedAt: of.endedAt, moves, ahead, behind, castled,
    score: result === '1/2-1/2' ? 0.5 : (result === '1-0') === of.white ? 1 : 0,
    rating: rated(tags[mine!]), opponentRating: rated(tags[theirs!]), pace: of.pace ?? paceOf(tags['TimeControl']),
    ending: endingOf(of.ending ?? tags['Termination'] ?? '', lineEnd(root), result === '1/2-1/2'),
  };
}

interface Found { readonly pgn: string; readonly of: Parameters<typeof studyGame>[1] }
const OWN_PAGE = 30;
/** Lichess sends some twenty games a second. */
const LICHESS_PAGE = 100;
const PACES: Readonly<Record<string, Pace>> = { ultrabullet: 'bullet', bullet: 'bullet', blitz: 'blitz', rapid: 'rapid', classical: 'classical', correspondence: 'daily' };
const ENDINGS: Readonly<Record<string, string>> = { checkmate: 'checkmate', resignation: 'resigned', timeout: 'time', no_show: 'abandoned' };

async function* ownGames(client: GambitClient, handle: string, userId: string): AsyncGenerator<Found[]> {
  for (let before: string | undefined; ;) {
    const page = await client.users.games(handle, { limit: OWN_PAGE, pgn: true, ...(before ? { before } : {}) });
    yield page.map((game) => ({ pgn: game.variant === 'standard' ? game.pgn ?? '' : '', of: {
      white: game.whiteId === userId, opponent: game.opponentHandle ?? '?', endedAt: Date.parse(game.endedAt ?? game.startedAt), id: game.id,
      pace: PACES[game.speed] ?? 'classical', ending: ENDINGS[game.termination ?? ''] ?? '',
    } }));
    if (page.length < OWN_PAGE) return;
    before = page.at(-1)!.id;
  }
}
async function* gamesElsewhere(site: ImportSite, name: string, most: number): AsyncGenerator<Found[]> {
  for (let page = await outsideGames(site, name, Math.min(most, LICHESS_PAGE)); ;) {
    yield page.games.map(({ pgn, playerColor, opponent, endedAt }) => ({ pgn, of: { white: playerColor === 'white', opponent, endedAt } }));
    if (!page.older) return;
    page = await page.older();
  }
}

export interface Asked { readonly source: GameSource; readonly name: string; readonly most: number }
/** Games of other kinds are passed over, but not without end: at most so many are looked at for each one asked for. */
const LOOKED = 3;
/** Reading a game takes a few milliseconds, so the page breathes after this many. */
const BREATH = 8;

/** Read the latest games, oldest last, telling how far it is. `alive` false stops it. */
export async function readGames(client: GambitClient, { source, name, most }: Asked, userId: string | null, alive: () => boolean, progress: (read: number) => void): Promise<StudiedGame[]> {
  const pages = source === 'morphy' ? ownGames(client, name, userId ?? '') : gamesElsewhere(source, name, most);
  const read: StudiedGame[] = [];
  let looked = 0;
  for await (const page of pages) {
    for (const { pgn, of } of page) {
      if (!alive() || read.length === most) return read;
      const game = studyGame(pgn, of);
      if (game) read.push(game);
      if (++looked % BREATH === 0) { progress(read.length); await new Promise((go) => setTimeout(go)); }
    }
    progress(read.length);
    if (!alive() || read.length >= most || looked >= most * LOOKED) return read;
  }
  return read;
}
