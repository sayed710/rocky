/** What a player's games say when they are counted. Nothing here asks an engine or draws anything. */
import type { StudiedGame, StudiedMove } from './insight-games.js';
import type { NameOpening } from './opening-names.js';

export interface Tally { readonly wins: number; readonly draws: number; readonly losses: number; readonly games: number; /** 0 to 1. */ readonly score: number }
export function tally(games: readonly StudiedGame[]): Tally {
  const wins = games.filter(({ score }) => score === 1).length, draws = games.filter(({ score }) => score === 0.5).length;
  return { wins, draws, losses: games.length - wins - draws, games: games.length, score: games.length ? (wins + draws / 2) / games.length : 0 };
}

export interface PlayedOpening {
  readonly family: string;
  readonly white: boolean;
  readonly games: readonly StudiedGame[];
  readonly record: Tally;
  /** Points won or lost against what the ratings promised, less the player's usual luck with that colour. */
  readonly against: number;
  /** The moves that lead there, as most of the games went. */
  readonly moves: readonly StudiedMove[];
}
/** Openings met at least this often are worth a word. */
export const ENOUGH = 5;

/** What the ratings promise a player in one game, from 0 to 1; even when either is unknown. */
export const promised = ({ rating, opponentRating }: StudiedGame): number =>
  rating === null || opponentRating === null ? 0.5 : 1 / (1 + 10 ** ((opponentRating - rating) / 400));
const surplus = (games: readonly StudiedGame[]): number => games.reduce((sum, game) => sum + game.score - promised(game), 0);

/** Openings by colour, the most played first. */
export function openingsOf(games: readonly StudiedGame[], nameOf: NameOpening): PlayedOpening[] {
  const groups = new Map<string, { games: StudiedGame[]; moves: readonly StudiedMove[]; family: string; white: boolean }>();
  for (const game of games) {
    const name = nameOf(game.moves.map(({ uci }) => uci));
    if (!name) continue;
    const key = `${game.white} ${name.family}`, group = groups.get(key);
    if (group) group.games.push(game);
    else groups.set(key, { games: [game], moves: game.moves.slice(0, name.plies), family: name.family, white: game.white });
  }
  const usual = (white: boolean): number => { const mine = games.filter((game) => game.white === white); return mine.length ? surplus(mine) / mine.length : 0; };
  const average = { true: usual(true), false: usual(false) };
  return [...groups.values()].map(({ games: met, moves, family, white }) => {
    const record = tally(met);
    return { family, white, games: met, record, moves, against: surplus(met) - average[`${white}`] * met.length };
  }).sort((a, b) => b.record.games - a.record.games);
}

/** The opening that took the most points from the player, when one took a whole point. */
export const openingToFix = (openings: readonly PlayedOpening[]): PlayedOpening | null =>
  openings.filter(({ record, against }) => record.games >= ENOUGH && against <= -1).sort((a, b) => a.against - b.against)[0] ?? null;
export const bestOpening = (openings: readonly PlayedOpening[]): PlayedOpening | null =>
  openings.filter(({ record, against }) => record.games >= ENOUGH && against >= 1).sort((a, b) => b.against - a.against)[0] ?? null;

export interface Branch { readonly uci: string; readonly san: string; readonly record: Tally; readonly games: readonly StudiedGame[] }
/** The moves played from a position in these games, the most played first. A game that came there twice counts once. */
export function branches(games: readonly StudiedGame[], position: string): Branch[] {
  const found = new Map<string, { san: string; games: StudiedGame[] }>();
  for (const game of games) {
    const move = game.moves.find(({ from }) => from === position);
    if (!move) continue;
    const known = found.get(move.uci);
    if (known) known.games.push(game);
    else found.set(move.uci, { san: move.san, games: [game] });
  }
  return [...found].map(([uci, { san, games: with_ }]) => ({ uci, san, games: with_, record: tally(with_) })).sort((a, b) => b.record.games - a.record.games);
}

export interface Habit { readonly position: string; readonly ply: number; readonly white: boolean; readonly uci: string; readonly san: string; readonly before: readonly StudiedMove[]; readonly record: Tally; readonly games: readonly StudiedGame[] }
const HABIT_PLIES = 30;
/** White's first two moves and Black's first are a matter of taste. After them a move can already lose a pawn. */
const FIRST_PLY = 3;

/** Moves the player makes again and again in the opening, the ones that went worst first, a common move before a rare one. */
export function habits(games: readonly StudiedGame[], atLeast = 3): Habit[] {
  const met = new Map<string, { move: StudiedMove; ply: number; game: StudiedGame; games: StudiedGame[] }>();
  for (const game of games) {
    const seen = new Set<string>();
    game.moves.slice(0, HABIT_PLIES).forEach((move, ply) => {
      if ((ply % 2 === 0) !== game.white || ply < FIRST_PLY) return;
      const key = `${move.from} ${move.uci}`;
      if (seen.has(key)) return;
      seen.add(key);
      const known = met.get(key);
      if (known) known.games.push(game);
      else met.set(key, { move, ply, game, games: [game] });
    });
  }
  const pain = ({ record }: Habit): number => (1 - record.score) * Math.sqrt(record.games);
  return [...met.values()].filter(({ games: with_ }) => with_.length >= atLeast)
    .map(({ move, ply, game, games: with_ }): Habit => ({ position: move.from, ply, white: game.white, uci: move.uci, san: move.san, before: game.moves.slice(0, ply), record: tally(with_), games: with_ }))
    .sort((a, b) => pain(b) - pain(a) || a.ply - b.ply);
}

export type FactName = 'streak' | 'hour' | 'length' | 'strength' | 'castling' | 'ahead' | 'behind' | 'weekday';
export interface Fact { readonly name: FactName; readonly groups: readonly { readonly key: string; readonly record: Tally }[] }
/** Two games further apart than this were not one sitting. */
const SITTING_MS = 2 * 3_600_000;
const RIVAL = 60;
const LEAD = 3;

/** The same games split in several ways. Only splits with something on both sides are told. */
export function facts(games: readonly StudiedGame[]): Fact[] {
  const inOrder = [...games].sort((a, b) => a.endedAt - b.endedAt);
  const after = new Map(inOrder.map((game, i) => {
    const last = inOrder[i - 1];
    return [game, !last || game.endedAt - last.endedAt > SITTING_MS ? '' : last.score === 1 ? 'won' : last.score === 0 ? 'lost' : ''];
  }));
  const split = (name: FactName, keys: readonly string[], keyOf: (game: StudiedGame) => string): Fact =>
    ({ name, groups: keys.map((key) => ({ key, record: tally(games.filter((game) => keyOf(game) === key)) })).filter(({ record }) => record.games > 0) });
  const all = [
    split('streak', ['won', 'lost'], (game) => after.get(game)!),
    split('strength', ['stronger', 'equal', 'weaker'], ({ rating, opponentRating }) => (rating === null || opponentRating === null ? '' : opponentRating - rating > RIVAL ? 'stronger' : rating - opponentRating > RIVAL ? 'weaker' : 'equal')),
    split('hour', ['night', 'morning', 'noon', 'evening'], ({ endedAt }) => { const hour = new Date(endedAt).getHours(); return hour < 6 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'noon' : 'evening'; }),
    split('weekday', ['0', '1', '2', '3', '4', '5', '6'], ({ endedAt }) => String(new Date(endedAt).getDay())),
    split('length', ['short', 'middle', 'long'], ({ moves }) => (moves.length <= 50 ? 'short' : moves.length <= 90 ? 'middle' : 'long')),
    split('castling', ['early', 'late', 'never'], ({ castled, moves }) => (castled === null ? (moves.length < 30 ? '' : 'never') : castled <= 10 ? 'early' : 'late')),
  ].filter(({ groups }) => groups.length > 1);
  const held = tally(games.filter(({ ahead }) => ahead >= LEAD)), came = tally(games.filter(({ behind }) => behind >= LEAD));
  if (held.games) all.push({ name: 'ahead', groups: [{ key: 'ahead', record: held }] });
  if (came.games) all.push({ name: 'behind', groups: [{ key: 'behind', record: came }] });
  return all;
}

export interface Rival { readonly name: string; readonly record: Tally }
export interface Milestones {
  /** Wins over the strongest players, the strongest first. */
  readonly bestWins: readonly StudiedGame[];
  /** The longest run of wins, oldest game first. */
  readonly streak: readonly StudiedGame[];
  /** Whoever was met again and again. */
  readonly rivals: readonly Rival[];
}
const BEST_WINS = 3;
const RIVALS = 5;
/** An opponent met this often is a rival. */
const OFTEN = 3;
export function milestones(games: readonly StudiedGame[]): Milestones {
  const wins = games.filter(({ score, opponentRating }) => score === 1 && opponentRating !== null);
  let streak: StudiedGame[] = [], running: StudiedGame[] = [];
  for (const game of [...games].sort((a, b) => a.endedAt - b.endedAt)) {
    running = game.score === 1 ? [...running, game] : [];
    if (running.length > streak.length) streak = running;
  }
  const met = new Map<string, StudiedGame[]>();
  for (const game of games) if (game.opponent !== '?') met.set(game.opponent, [...(met.get(game.opponent) ?? []), game]);
  return {
    bestWins: wins.sort((a, b) => b.opponentRating! - a.opponentRating!).slice(0, BEST_WINS), streak,
    rivals: [...met].map(([name, played]) => ({ name, record: tally(played) }))
      .filter(({ record }) => record.games >= OFTEN).sort((a, b) => b.record.games - a.record.games).slice(0, RIVALS),
  };
}

export interface Finding { readonly name: FactName; readonly key: string; readonly record: Tally; readonly rest: Tally }
const SURE_GAMES = 10;
/** How likely chance may be to put anything at all among the findings. */
const CHANCE = 0.05;
/** How likely chance alone is to differ by so many standard errors, up or down (Abramowitz and Stegun, 26.2.17). */
export function byChance(errors: number): number {
  const t = 1 / (1 + 0.2316419 * errors);
  return 2 * Math.exp(-errors * errors / 2) / Math.sqrt(2 * Math.PI) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
}
/** Where one group differs from the others by more than chance explains, the clearest first. */
export function findings(all: readonly Fact[]): Finding[] {
  const found: (Finding & { readonly weight: number })[] = [];
  let compared = 0;
  for (const { name, groups } of all) {
    if (groups.length < 2) continue;
    for (const { key, record } of groups) {
      const others = groups.filter((group) => group.key !== key).map((group) => group.record);
      const sum = (of: 'wins' | 'draws' | 'losses' | 'games'): number => others.reduce((total, one) => total + one[of], 0);
      const rest: Tally = { wins: sum('wins'), draws: sum('draws'), losses: sum('losses'), games: sum('games'), score: (sum('wins') + sum('draws') / 2) / (sum('games') || 1) };
      if (record.games < SURE_GAMES || rest.games < SURE_GAMES) continue;
      // The two sides of a split in two are one comparison.
      compared += groups.length === 2 ? 0.5 : 1;
      const both = (record.score * record.games + rest.score * rest.games) / (record.games + rest.games);
      const spread = Math.sqrt(both * (1 - both) * (1 / record.games + 1 / rest.games));
      const weight = spread ? Math.abs(record.score - rest.score) / spread : 0;
      // Losing to the strong and beating the weak is no news.
      if (name === 'strength' && (key === 'equal' || (key === 'weaker') === record.score > rest.score)) continue;
      found.push({ name, key, record, rest, weight });
    }
  }
  // Two sides of one split say the same thing twice.
  const told = new Set<string>();
  // The more is compared, the more often chance alone stands out somewhere.
  return found.filter(({ weight }) => byChance(weight) * compared < CHANCE).sort((a, b) => b.weight - a.weight).filter(({ name }) => !told.has(name) && told.add(name));
}
