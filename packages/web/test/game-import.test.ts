import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { accountName, ImportError, outsideGames } from '../src/app/game-import.js';
import { outsideReviewRequest } from '../src/app/outside-review.js';
import { parsePgn } from '../src/app/move-tree.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Answers by the end of the address, and records what was asked. */
function site(answers: Readonly<Record<string, unknown>>): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    const answer = Object.entries(answers).find(([part]) => url.includes(part))?.[1];
    if (answer === undefined) return new Response('{}', { status: 404 });
    if (typeof answer === 'number') return new Response('', { status: answer });
    return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer));
  }) as typeof fetch;
  return asked;
}
const pgn = (result: string, extra = ''): string => `[White "me"]\n[Black "them"]\n${extra}[Result "${result}"]\n\n1. e4 {[%clk 0:02:59.9]} 1... e5 2. Nf3 ${result}\n`;

test('an account name is read from a name or a profile link', () => {
  assert.equal(accountName('  Some_One-1 '), 'Some_One-1');
  assert.equal(accountName('https://lichess.org/@/thibault'), 'thibault');
  assert.equal(accountName('https://www.chess.com/member/hikaru/'), 'hikaru');
  assert.equal(accountName('two words'), '');
  assert.equal(accountName('../admin?x=1'), '');
  assert.equal(accountName(''), '');
});

test('Lichess games are told from the player’s side, and games we cannot replay are left out', async () => {
  const me = { user: { id: 'me', name: 'Me' }, rating: 1500 }, them = { user: { id: 'them', name: 'Them' }, rating: 1600 };
  const line = (over: object): string => JSON.stringify({ variant: 'standard', createdAt: 5, lastMoveAt: 9, pgn: pgn('1-0'), players: { white: me, black: them }, ...over });
  const asked = site({ 'games/user/ME?': [line({}), line({ players: { white: { aiLevel: 3 }, black: me } }), line({ variant: 'antichess' }), line({ pgn: pgn('*') })].join('\n') + '\n' });
  const { games, older } = await outsideGames('lichess', 'ME');
  assert.deepEqual(games.map(({ playerColor, opponent, rating, result, moves, endedAt }) => ({ playerColor, opponent, rating, result, moves, endedAt })), [
    { playerColor: 'white', opponent: 'Them', rating: 1600, result: 'won', moves: 2, endedAt: 9 },
    { playerColor: 'black', opponent: 'Stockfish 3', rating: null, result: 'lost', moves: 2, endedAt: 9 },
  ]);
  assert.equal(older, null);
  assert.equal(asked.length, 1);
});

test('Chess.com months are read newest first, 30 games at a time, with variants named as we name them', async () => {
  const game = (n: number, over: object = {}): object => ({
    rules: 'chess', end_time: n, pgn: pgn('1/2-1/2'), white: { username: 'Them', rating: 900 }, black: { username: 'Me', rating: 1000 }, ...over,
  });
  const asked = site({
    '/games/archives': { archives: ['https://api.chess.com/pub/player/me/games/2026/10', 'https://api.chess.com/pub/player/me/games/2026/11', 'https://api.chess.com/pub/player/me/games/2026/12'] },
    '/games/2026/12': { games: [game(1, { rules: 'bughouse' })] },
    '/games/2026/11': { games: Array.from({ length: 31 }, (_, i) => game(i)) },
    '/games/2026/10': { games: [game(7, { rules: 'threecheck', pgn: pgn('0-1', '[Variant "3 Check"]\n') })] },
  });
  const first = await outsideGames('chess.com', 'Me');
  assert.equal(first.games.length, 30);
  assert.deepEqual([first.games[0]!.endedAt, first.games[0]!.result, first.games[0]!.opponent], [30_000, 'draw', 'Them']);
  const second = await first.older!();
  assert.equal(second.games.length, 1);
  assert.equal(asked.length, 3, 'a month already read is not asked for again');
  const third = await second.older!();
  assert.equal(third.older, null);
  assert.equal(parsePgn(third.games[0]!.pgn).root.position.variant, 'threecheck');
});

test('the moves of a game from a set-up position are counted from where it began', async () => {
  const text = '[Event "Round 1. Final"]\n[FEN "4k3/8/8/8/8/8/4P3/4K3 b - - 0 37"]\n[Result "1-0"]\n\n37... Kd7 38. e4 Kd6 1-0';
  const me = { user: { id: 'me', name: 'Me' } };
  site({ 'games/user/me?': JSON.stringify({ variant: 'fromPosition', createdAt: 5, pgn: text, players: { white: me } }) });
  assert.equal((await outsideGames('lichess', 'me')).games[0]!.moves, 2);
});

test('months with nothing to replay are passed over a few at a time', async () => {
  const months = Array.from({ length: 9 }, (_, i) => `https://api.chess.com/pub/player/me/games/2026/0${i + 1}`);
  const asked = site({ '/games/archives': { archives: months }, '/games/2026/': { games: [] } });
  const first = await outsideGames('chess.com', 'me');
  assert.deepEqual([first.games.length, asked.length], [0, 7]);
  assert.equal((await first.older!()).older, null);
  assert.equal(asked.length, 10);
});

test('each way of failing has its own reason', async () => {
  const reason = async (answers: Record<string, unknown>): Promise<unknown> => {
    site(answers);
    return outsideGames('chess.com', 'me').then(() => 'nothing failed', (error: unknown) => (error as ImportError).reason);
  };
  assert.equal(await reason({}), 'missing');
  assert.equal(await reason({ archives: 429 }), 'busy');
  assert.equal(await reason({ archives: 500 }), 'offline');
  assert.equal(await reason({ archives: 'not json' }), 'offline');
  globalThis.fetch = (() => Promise.reject(new TypeError('blocked'))) as typeof fetch;
  await assert.rejects(outsideGames('lichess', 'me'), { reason: 'offline' });
});

test('only a finished game that is not ours can be sent for review', () => {
  const finished = parsePgn(pgn('0-1', '[WhiteElo "1450"]\n[BlackElo "?"]\n'));
  assert.deepEqual(outsideReviewRequest({ ...finished, playerColor: 'black' }),
    { variant: 'standard', moves: ['e2e4', 'e7e5', 'g1f3'], result: '0-1', playerColor: 'black', whiteRating: 1450 });
  assert.equal(outsideReviewRequest(parsePgn(pgn('*'))), null);
  assert.equal(outsideReviewRequest({ ...finished, gameId: 'ours' }), null);
  assert.equal(outsideReviewRequest(parsePgn('[Result "1-0"]\n\n1-0')), null, 'no moves, no review');
  // The board itself says how it ended.
  assert.equal(outsideReviewRequest(parsePgn('1. f3 e5 2. g4 Qh4#'))?.result, '0-1');
  const placed = parsePgn('[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]\n[Result "1-0"]\n\n1. e4 1-0');
  assert.equal(outsideReviewRequest(placed)?.fen, '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1');
});
