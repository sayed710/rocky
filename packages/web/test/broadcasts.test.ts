import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { clockNow } from '../src/app/broadcast-boards.js';
import { broadcastsNow, roundPage, standings, type BroadcastGame } from '../src/app/broadcast-api.js';
import { judgeGuess } from '../src/app/guess-moves.js';
import { parsePgn } from '../src/app/move-tree.js';
import { parseRoute, routeToPath } from '../src/app/router.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const answers = (body: unknown): void => { globalThis.fetch = (async () => new Response(JSON.stringify(body))) as typeof fetch; };

const FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const player = (name: string, clockMs: number | null = null) => ({ name, title: '', rating: null, country: '', clockMs });
const game = (white: string, black: string, result: BroadcastGame['result']): BroadcastGame =>
  ({ id: 'game0001', white: player(white, 60_000), black: player(black, 50_000), fen: FEN, lastMove: 'e2e4', result, thinkingMs: 5000 });

test('a round is read, and what is broken in it is left out', async () => {
  answers({
    tour: { id: 'tour0001', name: 'Cup', tier: 5, info: { standings: 'javascript:alert(1)' } },
    round: { id: 'round001', name: 'Round 1', finished: true },
    games: [
      { id: 'game0001', fen: FEN, players: [{ name: 'A', clock: 6000 }, {}], lastMove: 'e2e4', status: '½-½' },
      { id: '../../etc', fen: FEN, players: [] }, { id: 'game0002', fen: '<b>', players: [] }, null,
    ],
  });
  const { event, round, games, sections } = await roundPage('round001');
  assert.equal(event.table, null);
  assert.equal(round.state, 'over');
  assert.deepEqual(sections, []);
  assert.equal(games.length, 1);
  assert.deepEqual([games[0]!.result, games[0]!.white.clockMs, games[0]!.black.name], ['1/2-1/2', 60_000, '?']);
});

test('events are sorted into live and coming, the soonest first', async () => {
  const entry = (id: string, over: object) => ({ tour: { id, name: id }, round: { id, name: 'Round 1', ...over } });
  answers({ active: [entry('live0001', { ongoing: true }), entry('soon0002', { startsAt: 20 })], upcoming: [entry('soon0001', { startsAt: 10 }), entry('unknown1', {})] });
  const { live, soon, over } = await broadcastsNow();
  assert.deepEqual(live.map(({ round }) => round.id), ['live0001']);
  assert.deepEqual(soon.map(({ round }) => round.id), ['soon0001', 'soon0002']);
  assert.deepEqual(over, { entries: [], next: null });
});

test('points are added up over the games that have ended', () => {
  const table = standings([game('A', 'B', '1-0'), game('B', 'C', '1/2-1/2'), game('C', 'A', null)]);
  assert.deepEqual(table.map(({ player: { name }, points, played }) => [name, points, played]), [['A', 1, 1], ['C', 0.5, 1], ['B', 0.5, 2]]);
});

test('the clock runs for the side to move of a game still played', () => {
  assert.equal(clockNow(game('A', 'B', null), 'b', 10_000), 35_000);
  assert.equal(clockNow(game('A', 'B', null), 'w', 10_000), 60_000);
  assert.equal(clockNow(game('A', 'B', '1-0'), 'b', 10_000), 50_000);
  assert.equal(clockNow(game('A', 'B', null), 'b', 90_000), 0);
});

test('the addresses of rounds and games are read and written, and broken ones are refused', () => {
  for (const path of ['/broadcasts', '/broadcasts/round001', '/broadcasts/round001/game0001']) assert.equal(routeToPath(parseRoute(path)), path);
  for (const path of ['/broadcasts/x', '/broadcasts/round001/..%2F..', '/broadcasts/round001/game0001/more']) assert.equal(parseRoute(path).name, 'not-found');
});

test('a guess is judged by the move played and by the engine', () => {
  const line = (move: string, value: number, type: 'cp' | 'mate' = 'cp') => ({ multipv: 1, evaluation: { type, value }, moves: [move], depth: 1, nodes: 1, timeMs: 1 });
  const engine = (...lines: ReturnType<typeof line>[]) => ({ lines }) as never;
  assert.equal(judgeGuess('e7e5', 'e7e5'), 'same');
  assert.equal(judgeGuess('c7c5', 'e7e5'), 'other');
  assert.equal(judgeGuess('c7c5', 'e7e5', engine(line('e7e5', 30), line('c7c5', 10))), 'as-good');
  assert.equal(judgeGuess('c7c5', 'e7e5', engine(line('e7e5', 31), line('c7c5', 10))), 'other');
  assert.equal(judgeGuess('c7c5', 'e7e5', engine(line('c7c5', 10))), 'as-good');
  assert.equal(judgeGuess('c7c5', 'e7e5', engine(line('e7e5', 900), line('c7c5', 3, 'mate'))), 'as-good');
});

test('clocks and evaluations are read from the moves, seen by the side to move', () => {
  const { root } = parsePgn('1. e4 { [%eval 0.3] [%clk 1:02:03] } e5 { [%eval #-2] a word } *');
  const [e4] = root.children, [e5] = e4!.children;
  assert.deepEqual([e4!.clock, e4!.told, e4!.comment], [3723, { type: 'cp', value: -30 }, '']);
  assert.deepEqual([e5!.clock, e5!.told, e5!.comment], [undefined, { type: 'mate', value: -2 }, 'a word']);
});
