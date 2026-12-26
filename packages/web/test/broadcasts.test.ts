import assert from 'node:assert/strict';
import test from 'node:test';
import type { BroadcastsApi } from '../src/api/broadcasts.js';
import type { BroadcastGame, BroadcastRoundPage } from '../src/api/models.js';
import { clockNow } from '../src/app/broadcast-boards.js';
import { followRound, linkedTournament, standings } from '../src/app/broadcast-api.js';
import { judgeGuess } from '../src/app/guess-moves.js';
import { parsePgn } from '../src/app/move-tree.js';
import { parseRoute, routeToPath } from '../src/app/router.js';

const CUP = '13e6fb49-52e6-4652-a6d0-bb2e312ef66d';
const FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const player = (name: string, clockMs: number | null = null) => ({ name, title: '', country: '', clockMs });
const game = (white: string, black: string, result: BroadcastGame['result'], over = result !== null): BroadcastGame =>
  ({ id: '1', white: player(white, 60_000), black: player(black, 50_000), fen: FEN, lastMove: 'e2e4', result, over, thinkingMs: 5000 });

test('a tournament is followed in the round found first, until that round is over', async () => {
  const asked: string[] = [], waits: number[] = [];
  const states = ['live', 'over'] as const;
  const api = { round: async (id: string) => { asked.push(id); return { round: { id: `${CUP}-2`, state: states[asked.length - 1] } } as BroadcastRoundPage; } } as unknown as BroadcastsApi;
  const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  await new Promise<void>((done) => {
    const win = { document: doc, clearTimeout() {}, setTimeout: (run: () => void, ms: number) => { waits.push(ms); setImmediate(run); return 1; } } as unknown as Window;
    followRound(win, api, CUP, ({ round }) => { if (round.state === 'over') setImmediate(done); }, () => assert.fail());
  });
  assert.deepEqual([asked, waits], [[CUP, `${CUP}-2`], [10_000]]);
});

test('a pasted link of the boards leads to its tournament', () => {
  assert.equal(linkedTournament(`https://view.livechesscloud.com/#${CUP.toUpperCase()}`), CUP);
  assert.equal(linkedTournament('Hastings'), null);
});

test('points are added up over the games that have ended', () => {
  const table = standings([game('A', 'B', '1-0'), game('B', 'C', '1/2-1/2'), game('C', 'A', null)]);
  assert.deepEqual(table.map(({ player: { name }, points, played }) => [name, points, played]), [['A', 1, 1], ['C', 0.5, 1], ['B', 0.5, 2]]);
});

test('the clock runs for the side to move of a game still played', () => {
  assert.equal(clockNow(game('A', 'B', null), 'b', 10_000), 35_000);
  assert.equal(clockNow(game('A', 'B', null), 'w', 10_000), 60_000);
  assert.equal(clockNow(game('A', 'B', '1-0'), 'b', 10_000), 50_000);
  assert.equal(clockNow(game('A', 'B', null, true), 'b', 10_000), 50_000, 'the boards were switched off');
  assert.equal(clockNow(game('A', 'B', null), 'b', 90_000), 0);
});

test('the addresses of rounds and games are read and written, and broken ones are refused', () => {
  for (const path of ['/broadcasts', `/broadcasts/${CUP}`, `/broadcasts/${CUP}-9`, `/broadcasts/${CUP}-9/53`]) assert.equal(routeToPath(parseRoute(path)), path);
  for (const path of ['/broadcasts/x', '/broadcasts/round001', `/broadcasts/${CUP}-0`, `/broadcasts/${CUP}/..%2F..`, `/broadcasts/${CUP}/0`, `/broadcasts/${CUP}/1/more`]) assert.equal(parseRoute(path).name, 'not-found');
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

test('clocks and the time each move took are read from the moves', () => {
  const [e4] = parsePgn('1. e4 {[%clk 1:02:03][%emt 0:01:10]} e5 { a word } *').root.children, [e5] = e4!.children;
  assert.deepEqual([e4!.clock, e4!.spent, e4!.comment], [3723, 70, '']);
  assert.deepEqual([e5!.clock, e5!.spent, e5!.comment], [undefined, undefined, 'a word']);
});
