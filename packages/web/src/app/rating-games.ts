/**
 * Real games of players whose ratings are known, for guessing (ADR-0199). They come from the open arenas of Lichess
 * that are being played or have just ended; the browser asks Lichess directly, as it does for broadcasts.
 */
import { ask, ImportError } from './game-import.js';

export interface RatedPlayer { readonly name: string; readonly rating: number }
export interface RatedGame {
  readonly id: string;
  readonly white: RatedPlayer;
  readonly black: RatedPlayer;
  readonly winner: 'white' | 'black' | null;
  readonly ending: 'mate' | 'resign' | 'time' | 'draw';
  /** Minutes and seconds added, such as 5+3. */
  readonly pace: string;
  readonly speed: 'blitz' | 'rapid' | 'classical';
  readonly pgn: string;
}
export interface Arena { readonly id: string; readonly open: boolean; readonly winner: string | null }

const API = 'https://lichess.org/api';
/** Faster games say more about the clock than about the player. */
const SLOWEST_BULLET_S = 179;
const MIN_PLAYERS = 12;
const PLIES = { from: 30, to: 160 } as const;
export const LOWEST = 600, HIGHEST = 2600;
const BULLSEYE = 50, FAR = 500;
/** The guess is one number, so the two players must be about as strong. */
const MAX_GAP = 200;
const ENDINGS: Readonly<Record<string, RatedGame['ending']>> = { mate: 'mate', resign: 'resign', outoftime: 'time', draw: 'draw', stalemate: 'draw' };

type Raw = Readonly<Record<string, unknown>>;
const raw = (value: unknown): Raw => (value && typeof value === 'object' ? value as Raw : {});
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const isId = (value: string): boolean => /^[A-Za-z0-9]{8}$/.test(value);

export const ratingOf = ({ white, black }: Pick<RatedGame, 'white' | 'black'>): number => Math.round((white.rating + black.rating) / 2);

/** Rated arenas of ordinary chess that are slow enough, those without a limit to the rating apart from the others. */
export function arenasOf(answer: unknown): Arena[] {
  const lists = raw(answer);
  return [...list(lists['started']), ...list(lists['finished'])].map(raw).filter((one) => isId(text(one['id'])) && one['rated'] === true
    && raw(one['variant'])['key'] === 'standard' && !one['position'] && Number(raw(one['clock'])['limit']) > SLOWEST_BULLET_S && Number(one['nbPlayers']) >= MIN_PLAYERS)
    .map((one) => ({ id: text(one['id']), open: !one['maxRating'], winner: text(raw(one['winner'])['id']) || null }));
}

/** Clocks come in hundredths of a second, one for every half-move. */
function pgnOf(game: Raw, white: RatedPlayer, black: RatedPlayer, result: string, pace: string): string {
  const clocks = list(game['clocks']).map(Number);
  const time = (at: number): string => {
    const seconds = Math.round((clocks[at] ?? NaN) / 100);
    return Number.isFinite(seconds) ? ` { [%clk ${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}] }` : '';
  };
  const tags = { Event: text(raw(game['arenaTour'])['name']) || 'Lichess', Site: `https://lichess.org/${text(game['id'])}`, White: white.name, Black: black.name, Result: result,
    WhiteElo: white.rating, BlackElo: black.rating, TimeControl: pace, Opening: text(raw(game['opening'])['name']) };
  const moves = text(game['moves']).split(' ').map((san, at) => `${at % 2 ? '' : `${at / 2 + 1}. `}${san}${time(at)}`).join(' ');
  return `${Object.entries(tags).filter(([, value]) => value !== '').map(([name, value]) => `[${name} "${String(value).replace(/["\\]/g, '')}"]`).join('\n')}\n\n${moves} ${result}\n`;
}

/** A game that can be guessed, or null: finished properly, neither too short nor endless, and between equals. */
export function gameOf(value: unknown): RatedGame | null {
  const game = raw(value), players = raw(game['players']), id = text(game['id']), ending = ENDINGS[text(game['status'])], clock = raw(game['clock']);
  const [white, black] = (['white', 'black'] as const).map((side) => {
    const player = raw(players[side]), rating = player['rating'], name = text(raw(player['user'])['name']);
    // An unsettled rating says little, and who halves their own clock plays below their strength.
    return typeof rating === 'number' && name && !player['provisional'] && !player['berserk'] ? { name, rating } : null;
  });
  const plies = text(game['moves']).split(' ').length;
  if (!white || !black || !ending || !isId(id) || game['variant'] !== 'standard' || plies < PLIES.from || plies > PLIES.to || Math.abs(white.rating - black.rating) > MAX_GAP) return null;
  // Every game must be worth all the points to somebody.
  const real = ratingOf({ white, black });
  if (real < LOWEST - BULLSEYE || real > HIGHEST + BULLSEYE) return null;
  const winner = game['winner'] === 'white' || game['winner'] === 'black' ? game['winner'] : null;
  const initial = Number(clock['initial']) || 0, added = Number(clock['increment']) || 0;
  const whole = initial + 40 * added, pace = `${Math.round(initial / 6) / 10}+${added}`;
  return {
    id, white, black, winner, ending, pace, speed: whole < 480 ? 'blitz' : whole < 1500 ? 'rapid' : 'classical',
    pgn: pgnOf(game, white, black, winner === 'white' ? '1-0' : winner === 'black' ? '0-1' : '1/2-1/2', `${initial}+${added}`),
  };
}

const WAIT_MS = 7_000;
/** New games from one arena. */
const ENOUGH = 24;
/** Read a long answer line by line, hand over each part as it comes, and hang up as soon as there is enough of it. */
async function read(url: string, isNew: (id: string) => boolean, heard: (games: readonly RatedGame[]) => void): Promise<boolean> {
  const line = new AbortController(), timer = setTimeout(() => line.abort(), WAIT_MS);
  let rest = '', found = 0;
  const take = (lines: readonly string[]): void => {
    const games = lines.flatMap((one) => {
      try { return gameOf(JSON.parse(one)) ?? []; } catch { return []; /* An empty or broken line is no game. */ }
    }).filter(({ id }) => isNew(id));
    found += games.length;
    if (games.length) heard(games);
  };
  try {
    const answer = await fetch(url, { headers: { Accept: 'application/x-ndjson' }, credentials: 'omit', referrerPolicy: 'no-referrer', signal: line.signal });
    if (!answer.ok) throw new ImportError(answer.status === 429 ? 'busy' : 'offline');
    const reader = answer.body!.getReader(), words = new TextDecoder();
    for (let part = await reader.read(); !part.done && found < ENOUGH; part = await reader.read()) {
      const lines = (rest + words.decode(part.value, { stream: true })).split('\n');
      rest = lines.pop()!;
      take(lines);
    }
    if (found < ENOUGH) take([rest]);
  } catch (error) {
    if (!found) throw error instanceof ImportError ? error : new ImportError('offline');
  } finally {
    clearTimeout(timer);
    line.abort();
  }
  return found > 0;
}

const shuffled = <T>(all: readonly T[]): T[] => all.map((one) => [Math.random(), one] as const).sort(([a], [b]) => a - b).map(([, one]) => one);

/**
 * Games of all strengths: from two arenas with a limit to the rating, an open one, and the winner of an open one.
 * They are handed over as they come, so that the first can be shown while the others are still on their way.
 */
export async function findGames(heard: (games: readonly RatedGame[]) => void, wanted: () => boolean, isNew: (id: string) => boolean): Promise<void> {
  let arenas: readonly Arena[];
  try { arenas = shuffled(arenasOf(JSON.parse(await ask(`${API}/tournament`, 'application/json')))); } catch (error) { throw error instanceof ImportError ? error : new ImportError('offline'); }
  const open = arenas.filter((one) => one.open), limited = arenas.filter((one) => !one.open), [champion] = open.filter(({ winner }) => winner);
  const sources = shuffled([...limited.slice(0, 2), ...open.slice(0, 1)].map(({ id }) => `${id}/games?`)).concat(champion ? [`${champion.id}/games?player=${encodeURIComponent(champion.winner!)}&`] : []);
  let any = false, trouble: unknown = null;
  for (const source of sources) {
    if (!wanted()) return;
    try {
      any = await read(`${API}/tournament/${source}clocks=true&opening=true`, isNew, heard) || any;
    } catch (error) {
      trouble = error;
      // Lichess asks for a pause of a minute after this answer.
      if (error instanceof ImportError && error.reason === 'busy') break;
    }
  }
  // Every arena answered, but this visitor has guessed all their games.
  if (!any) throw trouble ?? new ImportError('missing');
}

/** Any strength is as likely as another, though most players are in the middle: a strength is drawn, then the game closest to it. */
export function drawGame(pool: readonly RatedGame[], seen: ReadonlySet<string>, random = Math.random): RatedGame | null {
  const from = pool.filter(({ id }) => !seen.has(id));
  if (!from.length) return null;
  const all = from.map(ratingOf), low = Math.min(...all), target = low + random() * (Math.max(...all) - low);
  return from.reduce((best, one) => (Math.abs(ratingOf(one) - target) < Math.abs(ratingOf(best) - target) ? one : best));
}

export const FULL_MARKS = 100;
/** All the points within fifty and only there, none from five hundred on. */
export const marks = (guess: number, real: number): number => {
  const off = Math.abs(guess - real);
  return off <= BULLSEYE ? FULL_MARKS : Math.min(FULL_MARKS - 1, Math.max(0, Math.round(FULL_MARKS * (FAR - off) / (FAR - BULLSEYE))));
};

/** What earlier guesses say about the guesser, kept in this browser. */
export interface GuessRecord {
  readonly seen: readonly string[];
  readonly games: number;
  /** The sums of how far off the guesses were, and of how much too high. */
  readonly off: number;
  readonly high: number;
  readonly best: number;
}
const KEY = 'morphy.ratingGuess';
const KEPT = 300;
const NONE: GuessRecord = { seen: [], games: 0, off: 0, high: 0, best: 0 };
export function readGuesses(win: Window): GuessRecord {
  try {
    const { seen, games, off, high, best } = JSON.parse(win.localStorage.getItem(KEY) ?? '{}') as Partial<GuessRecord>;
    const sums = [games, off, high, best].every((one) => Number.isFinite(one)) && games! >= 0;
    return { ...(sums ? { games: games!, off: off!, high: high!, best: best! } : NONE), seen: Array.isArray(seen) ? seen.filter((id) => typeof id === 'string') : [] };
  } catch { return NONE; }
}
function keep(win: Window, record: GuessRecord): GuessRecord {
  try { win.localStorage.setItem(KEY, JSON.stringify(record)); } catch { /* It counts for this visit only. */ }
  return record;
}
export function guessed(win: Window, id: string, guess: number, real: number): GuessRecord {
  const known = readGuesses(win);
  return keep(win, { ...known, seen: [...known.seen, id].slice(-KEPT), games: known.games + 1, off: known.off + Math.abs(guess - real), high: known.high + guess - real });
}
export function roundOver(win: Window, points: number): GuessRecord {
  const known = readGuesses(win);
  return points > known.best ? keep(win, { ...known, best: points }) : known;
}
