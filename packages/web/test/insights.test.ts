import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { afterEach } from 'node:test';
import type { GambitClient } from '../src/api/client.js';
import type { AnalysisResponse } from '../src/api/models.js';
import { bestOpening, branches, byChance, facts, findings, habits, milestones, openingToFix, openingsOf } from '../src/app/insight-facts.js';
import { materialOf, paceOf, positionKey, readGames, studyGame, type StudiedGame } from '../src/app/insight-games.js';
import { mistakesAmong } from '../src/app/insight-slips.js';
import { factWords, findingWords, gamesWord } from '../src/app/insight-words.js';
import { openingNames } from '../src/app/opening-names.js';
import { parseRoute, routeToPath } from '../src/app/router.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const NOON = Date.UTC(2026, 11, 1, 12), HOUR = 3_600_000;
const pgn = (moves: string, result: string, tags = ''): string => `[Result "${result}"]\n[TimeControl "300+3"]\n${tags}\n${moves} ${result}\n`;
function game(moves: string, score: 1 | 0.5 | 0, over: Partial<{ white: boolean; at: number; opponent: string; mine: number; theirs: number }> = {}): StudiedGame {
  const { white = true, at = NOON, opponent = 'rival', mine = 1500, theirs = 1500 } = over;
  const result = score === 0.5 ? '1/2-1/2' : (score === 1) === white ? '1-0' : '0-1';
  const [w, b] = white ? [mine, theirs] : [theirs, mine];
  return studyGame(pgn(moves, result, `[WhiteElo "${w}"]\n[BlackElo "${b}"]\n`), { white, opponent, endedAt: at })!;
}
const table = openingNames(['C20\tKing\'s Pawn Game\te2e4 e7e5', 'C40\tKing\'s Knight Opening\te2e4 e7e5 g1f3', 'C40\tDamiano Defense\te2e4 e7e5 g1f3 f7f6',
  'C30\tKing\'s Gambit\te2e4 e7e5 f2f4', 'B20\tSicilian Defense\te2e4 c7c5', 'B27\tSicilian Defense: Open\te2e4 c7c5 g1f3 d7d6 d2d4'].join('\n'));
const OPEN = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6', SICILIAN = '1. e4 c5 2. Nf3 d6 3. d4 cxd4';
const many = (count: number, make: (i: number) => StudiedGame): StudiedGame[] => Array.from({ length: count }, (_, i) => make(i));

test('a game is read for its player: result, ratings, pace, castling and the material they were ahead by', () => {
  const played = game('1. e4 d5 2. Nf3 dxe4 3. Ng5 e5 4. Bc4 Qxg5 5. O-O Qh5 6. a3 Qg6 7. a4 Qh5', 0, { mine: 1400, theirs: 1600 });
  assert.deepEqual([played.score, played.rating, played.opponentRating, played.pace, played.castled], [0, 1400, 1600, 'blitz', 5]);
  assert.equal(played.behind, 4);
  assert.equal(played.ahead, 0);
  assert.equal(played.moves[0]!.from, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -');
  assert.equal(game('1. e4 d5 2. exd5 Qxd5 3. Nc3 Qa5 4. d4 Nf6', 1).ahead, 0, 'a pawn taken and taken back is no lead');
});

test('games that are not ordinary chess, or cannot be read, are left out', () => {
  const of = { white: true, opponent: 'x', endedAt: NOON };
  assert.equal(studyGame(pgn('1. e4', '*'), of), null);
  assert.equal(studyGame(pgn('1. Ke5', '1-0'), of), null);
  assert.equal(studyGame(pgn('', '1-0'), of), null);
  assert.equal(studyGame(pgn('1. e4', '1-0', '[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]\n'), of), null);
});

test('time controls and material', () => {
  assert.deepEqual(['60', '180+2', '600', '1800+20', '1/86400', '40/7200', '-', undefined].map(paceOf), ['bullet', 'blitz', 'rapid', 'classical', 'daily', 'classical', 'classical', 'classical']);
  assert.equal(materialOf('4k3/8/8/8/8/8/PP6/R3K3 w - - 0 1'), 7);
  assert.equal(positionKey('8/8/8/8/8/8/8/K1k5 w - - 12 40'), '8/8/8/8/8/8/8/K1k5 w - -');
});

test('an opening is judged against what the ratings promise, and the one to fix cost the most', () => {
  const games = [...many(10, () => game(OPEN, 1)), ...many(8, () => game(SICILIAN, 0)), ...many(6, () => game(SICILIAN, 0, { white: false }))];
  const openings = openingsOf(games, table);
  assert.deepEqual(openings.map(({ family, white, record }) => [family, white, record.games]), [["King's Knight Opening", true, 10], ['Sicilian Defense', true, 8], ['Sicilian Defense', false, 6]]);
  const fix = openingToFix(openings)!;
  assert.deepEqual([fix.family, fix.white, fix.moves.map(({ san }) => san).join(' ')], ['Sicilian Defense', true, 'e4 c5']);
  assert.equal(bestOpening(openings)!.family, "King's Knight Opening");
  // Half the points against far stronger players is a good opening, not a bad one.
  const brave = openingsOf([...many(6, () => game(OPEN, 0.5, { theirs: 1900 })), ...many(6, () => game(SICILIAN, 0.5, { theirs: 1100 }))], table);
  assert.equal(bestOpening(brave)!.family, "King's Knight Opening");
  assert.equal(openingToFix(brave)!.family, 'Sicilian Defense');
  assert.equal(openingToFix(openingsOf(many(4, () => game(SICILIAN, 0)), table)), null);
});

test('the tree counts a game once, by where it went from the position', () => {
  const games = [game(OPEN, 1), game(OPEN, 0), game(SICILIAN, 0.5), game('1. Nf3 Nf6 2. Ng1 Ng8 3. e4 e5', 1)];
  const [first, second] = branches(games, games[0]!.moves[0]!.from);
  assert.deepEqual([first!.san, first!.record.games, first!.record.score, second!.san, second!.record.games], ['e4', 3, 0.5, 'Nf3', 1]);
});

test('a repeated mistake is found by the engine, a named gambit is not one, and a named blunder is', () => {
  const answer = (moves: readonly (readonly [string, number])[]): AnalysisResponse => ({ lines: moves.map(([uci, value]) => ({ moves: [uci], evaluation: { type: 'cp', value } })) }) as unknown as AnalysisResponse;
  const gambit = many(4, () => game('1. e4 e5 2. f4 d5', 0));
  const damiano = many(4, () => game('1. e4 e5 2. Nf3 f6 3. Nxe5', 0, { white: false }));
  const [bad] = habits(damiano);
  assert.deepEqual([bad!.san, bad!.ply, bad!.record.games], ['f6', 3, 4]);
  assert.equal(habits(gambit).length, 0, 'the first moves are not questioned');
  assert.equal(habits(damiano.slice(0, 2)).length, 0, 'twice is not a habit');
  const none = mistakesAmong([bad!], () => undefined, table);
  assert.deepEqual([none.questions, none.checked, none.ready.length], [[bad!.position], 0, 0]);
  // The move is not among the engine's lines: the position after it is asked about too.
  const before = answer([['b8c6', -30], ['d7d6', -45], ['g8f6', -200]]);
  const half = mistakesAmong([bad!], (at) => (at === bad!.position ? before : undefined), table);
  assert.equal(half.questions.length, 1);
  assert.notEqual(half.questions[0], bad!.position);
  const { ready: [slip] } = mistakesAmong([bad!], (at) => (at === bad!.position ? before : answer([['f3e5', 180]])), table);
  assert.deepEqual([slip!.san, slip!.best, slip!.accepted, slip!.line, slip!.games, slip!.white], ['f6', 'Nc6', ['b8c6', 'd7d6'], '1.e4 e5 2.Nf3', 4, false]);
  const mild = mistakesAmong([bad!], (at) => (at === bad!.position ? before : answer([['f3e5', 70]])), table);
  assert.deepEqual([mild.ready.length, mild.checked], [0, 1], 'a move with a name of its own may cost a little');
});

test('games are split into habits, and only what chance does not explain is told', () => {
  const day = 24 * HOUR;
  const games = [
    ...many(30, (i) => game(OPEN, i % 5 ? 1 : 0, { at: new Date(2026, 5, 1 + i, 10).getTime() })),
    ...many(30, (i) => game(OPEN, i % 5 ? 0 : 1, { at: new Date(2026, 5, 1 + i, 2).getTime() })),
  ];
  const all = facts(games), [clearest] = findings(all);
  assert.deepEqual([clearest!.name, clearest!.key === 'night' ? clearest!.record.score : clearest!.rest.score], ['hour', 0.2]);
  assert.equal(findings(facts(many(60, (i) => game(OPEN, i % 2 ? 1 : 0, { at: NOON + i * day })))).length, 0);
  assert.equal(findings(facts([...many(20, (i) => game(OPEN, 1, { theirs: 1200, at: NOON + 2 * i * day })), ...many(20, (i) => game(OPEN, 0, { theirs: 1800, at: NOON + (2 * i + 7) * day }))])).length, 0, 'beating the weak is no news');
  assert.deepEqual([1.96, 2.576, 3.291].map((errors) => Math.round(byChance(errors) * 1000)), [50, 10, 1]);
  // One weekday stands out by a little more than two standard errors, which among a dozen comparisons is nothing.
  const luck = many(140, (i) => game(OPEN, i % 7 ? (i % 2 ? 1 : 0) : i % 28 === 0 ? 0 : 1, { at: new Date(2026, 0, 1 + i, 12).getTime() }));
  assert.equal(findings(facts(luck)).length, 0);
  const tilt = [game(OPEN, 0, { at: NOON }), game(OPEN, 0, { at: NOON + HOUR }), game(OPEN, 1, { at: NOON + 20 * HOUR })];
  assert.deepEqual(facts(tilt).find(({ name }) => name === 'streak'), undefined, 'one side only is no split');
  for (const ar of [true, false]) {
    for (const { name, groups } of all) for (const { key } of groups) assert.ok(factWords(name, ar).groups[key], `${name} ${key}`);
    assert.ok(findingWords(clearest!, ar).text.includes('20%'));
  }
});

test('the best wins, the longest streak and the rivals', () => {
  const games = [game(OPEN, 1, { at: 4, theirs: 1700, opponent: 'strong' }), game(OPEN, 1, { at: 3 }), game(OPEN, 0, { at: 2, theirs: 2400 }), game(OPEN, 1, { at: 1 }), game(OPEN, 1, { at: 0 }), game(OPEN, 1, { at: 5 })];
  const { bestWins, streak, rivals } = milestones(games);
  assert.equal(bestWins[0]!.opponent, 'strong');
  assert.deepEqual(streak.map(({ endedAt }) => endedAt), [3, 4, 5]);
  assert.deepEqual(rivals.map(({ name, record }) => [name, record.games, record.losses]), [['rival', 5, 1]]);
});

test('games are read page by page up to the number asked for, here and elsewhere', async () => {
  const asked: unknown[] = [], own = pgn(OPEN, '0-1');
  const client = { users: { games: async (handle: string, options: { before?: string }) => {
    asked.push([handle, options]);
    const from = options.before ? 30 : 0;
    return many(30, (i) => ({ id: `g${from + i}`, whiteId: 'other', blackId: 'me', variant: from + i === 3 ? 'atomic' : 'standard', speed: 'rapid', startedAt: '2026-12-01T00:00:00Z', endedAt: null, termination: 'timeout', opponentHandle: 'x', pgn: from + i === 4 ? null : own }) as never);
  } } } as unknown as GambitClient;
  const counts: number[] = [];
  const mine = await readGames(client, { source: 'morphy', name: 'me', most: 40 }, 'me', () => true, (count) => counts.push(count));
  assert.equal(mine.length, 40);
  assert.deepEqual([mine[0]!.id, mine[0]!.white, mine[0]!.score, mine[0]!.pace, mine[0]!.ending], ['g0', false, 1, 'rapid', 'time']);
  assert.deepEqual(asked, [['me', { limit: 30, pgn: true }], ['me', { limit: 30, pgn: true, before: 'g29' }]]);
  assert.ok(counts.every((count, i) => i === 0 || count >= counts[i - 1]!));

  // Somebody who plays only other kinds of chess is not read to the end.
  let pages = 0;
  const atomic = { users: { games: async () => { pages++; return many(30, (i) => ({ id: `a${i}`, whiteId: 'me', variant: 'atomic', speed: 'blitz', startedAt: '2026-12-01T00:00:00Z', endedAt: null, pgn: null }) as never); } } } as unknown as GambitClient;
  assert.deepEqual(await readGames(atomic, { source: 'morphy', name: 'me', most: 100 }, 'me', () => true, () => {}), []);
  assert.equal(pages, 10);

  const urls: URL[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(new URL(url));
    return new Response(JSON.stringify({ variant: 'standard', createdAt: 5, pgn: pgn(OPEN, '1-0'), players: { white: { user: { id: 'fan', name: 'Fan' }, rating: 1500 }, black: { rating: 1510 } } }));
  }) as typeof fetch;
  assert.equal((await readGames(client, { source: 'lichess', name: 'Fan', most: 300 }, null, () => true, () => {})).length, 1);
  assert.equal(urls[0]!.searchParams.get('max'), '100');
  assert.deepEqual(await readGames(client, { source: 'lichess', name: 'Fan', most: 300 }, null, () => false, () => {}), []);
});

test('the names come from the table the server uses', () => {
  const source = readFileSync('../ai-features/src/opening-lines.ts', 'utf8');
  const names = openingNames(/`([^`]*)`;\s*$/.exec(source)![1]!);
  assert.equal(names('e2e4 c7c5 g1f3'.split(' '))!.family, 'Sicilian Defense');
  assert.equal(names([]), null);
});

test('counted games in Arabic, and the address', () => {
  assert.deepEqual([1, 2, 3, 10, 11, 100, 103].map((count) => gamesWord(count, true)), ['مباراة واحدة', 'مباراتان', '3 مباريات', '10 مباريات', '11 مباراة', '100 مباراة', '103 مباريات']);
  assert.deepEqual(parseRoute('/insights'), { name: 'insights' });
  assert.deepEqual(parseRoute('/insights/x'), { name: 'not-found' });
  assert.equal(routeToPath({ name: 'insights' }), '/insights');
});
