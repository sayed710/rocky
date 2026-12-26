import test from 'node:test';
import assert from 'node:assert/strict';
import { Position } from '@chess-platform/core';
import { createMistakePrediction } from '../src/analysis/composition.js';
import type { AnalysisPort } from '../src/analysis/service.js';
import { gameFrom, moveFromSan } from '../src/broadcasts/board-cloud.js';
import { BroadcastService } from '../src/broadcasts/broadcast-service.js';
import { announcements, findTournaments, ORGANISER_PAGES } from '../src/broadcasts/organisers.js';
import { GameReviewService } from '../src/game-review/service.js';
import { NullLogger } from '../src/ports/logger.js';
import { startHarness } from './helpers.js';

const CUP = '13e6fb49-52e6-4652-a6d0-bb2e312ef66d', OLD = '6d78096c-8fac-4e45-afa4-0fa5101c06b0', GONE = '0d42f1ba-9a48-4f67-aa11-62641be0d983';
const HOUR = 3_600_000;

/** Organisers' websites and the boards behind them, with a count of what was asked. */
function hall(now: () => number) {
  const files = new Map<string, unknown>(), asked: string[] = [];
  const person = (lname: string, fname: string, title: string | null = null) => ({ fname, mname: null, lname, title, federation: null, fideid: 1 });
  const put = (id: string, file: string, value: unknown): void => { files.set(`https://1.pool.livechesscloud.com/get/${id}/${file}`, value); };
  for (const id of [CUP, OLD]) files.set(`https://lookup.livechesscloud.com/meta/${id}`, { host: '1.pool.livechesscloud.com' });
  files.set(ORGANISER_PAGES[0]!, [
    { link: 'https://aicf.in/cup/', content: { rendered: `<a href="https://view.livechesscloud.com/#${CUP}">` } },
    { link: 'javascript:alert(1)', content: { rendered: `view.livechesscloud.com#${OLD} view.livechesscloud.com#${GONE}` } },
  ]);
  put(CUP, 'tournament.json', { name: 'City  Cup', location: 'Cairo', country: 'EG', timecontrol: "90' + 30\"", rounds: [{ count: 1, live: 0 }, { count: 2, live: 1 }, { count: 0, live: 0 }] });
  put(CUP, 'round-1/index.json', { date: '2026-01-01', pairings: [{ white: person('Adel', 'Mona'), black: person('Sami', 'Omar'), result: '1/2-1/2', live: false }] });
  put(CUP, 'round-1/game-1.json', { live: false, firstMove: now() - 24 * HOUR, chess960: 518, result: 'DRAW', clock: null, moves: ['d4 5400+3'] });
  put(CUP, 'round-2/index.json', { date: null, pairings: [
    { white: person('Adel', 'Mona', 'gm'), black: person('Sami', 'Omar', '<b>'), result: '*', live: true }, { white: null, black: person('Zaki', 'Ali'), result: '1-0', live: false }] });
  put(CUP, 'round-2/game-1.json', { live: true, firstMove: now() - HOUR, chess960: 518, result: null, clock: { white: 5000, black: 4900, time: now() - 7000 }, moves: ['e4 5410+20', 'e5 5400+30', 'Nf3 5000'] });
  put(OLD, 'tournament.json', { name: 'Old "Cup"', location: null, country: 'nowhere', timecontrol: null, rounds: [{ count: 1, live: 1 }] });
  put(OLD, 'round-1/index.json', { date: '2023-01-01', pairings: [{ white: person('A', 'B'), black: person('C', 'D'), result: '*', live: true }] });
  put(OLD, 'round-1/game-1.json', { live: true, firstMove: Date.UTC(2023, 0, 1), chess960: 518, result: null, clock: null, moves: ['e4', 'e4', 'e5'] });
  const fetcher = (async (url: string) => {
    asked.push(url);
    return files.has(url) ? new Response(JSON.stringify(files.get(url))) : new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  return { put, asked, fetcher };
}
type Hall = ReturnType<typeof hall>;
async function open(gameReview?: GameReviewService) {
  const place: { hall?: Hall } = {};
  const h = await startHarness({}, { ...(gameReview ? { gameReview } : {}), broadcasts: (clock) => new BroadcastService(clock, new NullLogger(), (place.hall = hall(() => clock.now())).fetcher) });
  return { h, hall: place.hall! };
}

test('tournaments announced by their organisers are listed with their present round', async () => {
  const { h } = await open();
  try {
    const { status, body } = await h.json('GET', '/v1/broadcasts');
    assert.equal(status, 200);
    assert.deepEqual(body.broadcasts.map(({ event, round }: any) => [event.id, event.name, event.place, event.country, event.page, round.number, round.state]), [
      [CUP, 'City Cup', 'Cairo', 'EG', 'https://aicf.in/cup/', 2, 'live'],
      // Its boards have said "live" since 2023, and the address it was announced at is not one to follow.
      [OLD, 'Old "Cup"', '', '', ORGANISER_PAGES[0], 1, 'over'],
    ]);
  } finally { await h.close(); }
});

test('an organiser who did not answer is asked again soon, and the others are left alone', async () => {
  let now = Date.UTC(2026, 11, 26), awake = false;
  const { asked, fetcher } = hall(() => now);
  const service = new BroadcastService({ now: () => now }, new NullLogger(), (async (url: string) => {
    if (url === ORGANISER_PAGES[0] && !awake) { asked.push(url); throw new Error('timeout'); }
    if (url === ORGANISER_PAGES[1]) { asked.push(url); return new Response('[]'); }
    return fetcher(url);
  }) as unknown as typeof fetch);
  assert.deepEqual(await service.all(), []);
  awake = true;
  now += 3 * 60_000;
  assert.deepEqual((await service.all()).map(({ event }) => event.id), [CUP, OLD]);
  assert.equal(asked.filter((url) => url === ORGANISER_PAGES[0]).length, 2);
  assert.equal(asked.filter((url) => url === ORGANISER_PAGES[1]).length, 1);
});

test('a round without a date is found by the boards that are on, and one without a move is still to come', async () => {
  let now = Date.UTC(2026, 11, 26, 12);
  const { put, asked, fetcher } = hall(() => now);
  const nobody = { white: null, black: null, result: '*', live: false };
  put(CUP, 'tournament.json', { name: 'Late Cup', rounds: [{ count: 5, live: 1 }, { count: 1, live: 0 }] });
  put(CUP, 'round-1/index.json', { date: null, pairings: [nobody, nobody, nobody, nobody, { ...nobody, live: true }] });
  put(CUP, 'round-1/game-5.json', { live: true, firstMove: now - HOUR, chess960: 518, moves: ['e4'] });
  put(CUP, 'round-2/index.json', { date: null, pairings: [nobody] });
  put(CUP, 'round-2/game-1.json', { live: false, firstMove: null, moves: [] });
  const service = new BroadcastService({ now: () => now }, new NullLogger(), fetcher);
  const [first] = await service.all();
  assert.deepEqual([first!.event.name, first!.round.number, first!.round.state, first!.round.startsAt], ['Late Cup', 1, 'live', now - HOUR]);
  assert.equal((await service.round(`${CUP}-2`)).round.state, 'soon');
  now += 2 * 60_000;
  asked.length = 0;
  await Promise.all([service.round(`${CUP}-1`), service.round(`${CUP}-2`), service.round(CUP)]);
  assert.equal(asked.filter((url) => url.endsWith(`${CUP}/tournament.json`)).length, 1, 'three visitors, one question');
});

test('a move corrected after the game is seen, but an old round is left alone', async () => {
  let now = Date.UTC(2026, 11, 26, 12);
  const { put, asked, fetcher } = hall(() => now), service = new BroadcastService({ now: () => now }, new NullLogger(), fetcher);
  const last = async (): Promise<string | null> => (await service.round(`${CUP}-1`)).games[0]!.lastMove;
  assert.equal(await last(), 'd2d4');
  put(CUP, 'round-1/game-1.json', { live: false, firstMove: now - 24 * HOUR, chess960: 518, result: 'DRAW', moves: ['d4', 'd5'] });
  now += 11 * 60_000;
  assert.equal(await last(), 'd2d4');
  now += 11 * 60_000;
  assert.equal(await last(), 'd7d5');
  now += 24 * HOUR;
  asked.length = 0;
  await last();
  assert.equal(asked.filter((url) => url.includes('/game-')).filter((url) => url.includes('round-1')).length, 0);
});

test('an organiser may send us on within his own website only', async () => {
  const asked: string[] = [], links: Record<string, string> = { 'https://www.club.example/live': 'https://club.example/live', 'https://www.trap.example/live': 'http://169.254.169.254/latest', 'https://www.round.example/live': '/live' };
  const fetcher = (async (url: string, init: RequestInit) => {
    asked.push(url);
    assert.equal(init.redirect, 'manual');
    return links[url] ? new Response(null, { status: 301, headers: { location: links[url] } }) : new Response(`view.livechesscloud.com/#${CUP}`);
  }) as unknown as typeof fetch;
  const { found, silent } = await findTournaments(fetcher, Object.keys(links));
  assert.deepEqual([...found.keys()], [CUP]);
  assert.deepEqual(silent, ['https://www.trap.example/live', 'https://www.round.example/live']);
  assert.ok(!asked.some((url) => url.includes('169.254')));
});

test('a round shows its boards with their clocks, and is asked for once however many look', async () => {
  const { h, hall: { asked, put } } = await open();
  try {
    const { body } = await h.json('GET', `/v1/broadcasts/${CUP}`);
    assert.deepEqual([body.round.id, body.round.state, body.rounds.map(({ number, state }: any) => [number, state])], [`${CUP}-2`, 'live', [[1, 'over'], [2, 'live']]]);
    const [first, second] = body.games;
    assert.deepEqual([first.white, first.black], [{ name: 'Adel, Mona', title: 'GM', country: '', clockMs: 5_000_000 }, { name: 'Sami, Omar', title: '', country: '', clockMs: 4_900_000 }]);
    assert.deepEqual([first.lastMove, first.result, first.over, first.thinkingMs], ['g1f3', null, false, 7000]);
    assert.deepEqual([second.white.name, second.result, second.over, second.lastMove], ['?', '1-0', true, null]);

    const games = (): number => asked.filter((url) => url.includes('/round-2/game-')).length, before = games();
    await Promise.all([h.json('GET', `/v1/broadcasts/${CUP}-2`), h.json('GET', `/v1/broadcasts/${CUP}-2/1`)]);
    assert.equal(games(), before, 'answered from what is known');
    h.clock.advance(9000);
    put(CUP, 'round-2/game-1.json', { live: true, firstMove: h.clock.now(), chess960: 518, result: null, clock: null, moves: ['e4 5410+20', 'e5 5400+30', 'Nf3 5000', 'Nc6 4800'] });
    await Promise.all([h.json('GET', `/v1/broadcasts/${CUP}-2`), h.json('GET', `/v1/broadcasts/${CUP}-2`)]);
    assert.equal(games(), before + 2, 'the live board, and the one that never showed a game');

    const { body: { pgn } } = await h.json('GET', `/v1/broadcasts/${CUP}-2/1`);
    assert.match(pgn, /\[White "Adel, Mona"\][\s\S]*\[Result "\*"\][\s\S]*\n1\. e4 \{\[%clk 1:30:10\]\[%emt 0:00:20\]\} e5 \{\[%clk 1:30:00\]\[%emt 0:00:30\]\} 2\. Nf3 \{\[%clk 1:23:20\]\} Nc6 \{\[%clk 1:20:00\]\} \*\n$/);
    assert.match((await h.json('GET', `/v1/broadcasts/${OLD}/1`)).body.pgn, /\[Event "Old \\"Cup\\""\][\s\S]*\n1\. e4 \*\n$/, 'known up to the move the board misread');
  } finally { await h.close(); }
});

test('what is not there is not found, and a silent hall is said to be silent', async () => {
  const { h, hall: { asked } } = await open();
  try {
    for (const path of [GONE, `${CUP}-3`, `${CUP}-0`, 'x', '..%2F..%2Fetc', `${CUP}-2/9`, `${CUP}-2/x`]) assert.equal((await h.json('GET', `/v1/broadcasts/${path}`)).status, 404, path);
    assert.ok(asked.every((url) => /^https:\/\/(lookup|1\.pool)\.livechesscloud\.com\//.test(url)));
    assert.equal((await h.json('GET', `/v1/broadcasts/${CUP}-2/1/kinds`)).status, 503, 'no engine');
  } finally { await h.close(); }
  const silent = await startHarness({}, { broadcasts: (clock) => new BroadcastService(clock, new NullLogger(), (async () => { throw new Error('no line'); }) as unknown as typeof fetch) });
  try {
    assert.equal((await silent.json('GET', `/v1/broadcasts/${CUP}`)).status, 503);
    assert.deepEqual((await silent.json('GET', '/v1/broadcasts')).body, { broadcasts: [] });
  } finally { await silent.close(); }
  const none = await startHarness();
  try { assert.equal((await none.json('GET', '/v1/broadcasts')).status, 503); } finally { await none.close(); }
});

test('an address that leads out of the boards\' own machines is not followed', async () => {
  const asked: string[] = [];
  const fetcher = (async (url: string) => { asked.push(url); return new Response(JSON.stringify({ host: 'evil.example/livechesscloud.com' })); }) as unknown as typeof fetch;
  await assert.rejects(new BroadcastService({ now: () => 0 }, new NullLogger(), fetcher).round(CUP), { status: 404 });
  assert.deepEqual(asked, [`https://lookup.livechesscloud.com/meta/${CUP}`]);
});

test('score sheets are read the way boards write them', () => {
  const from = (fen: string, san: string): string | undefined => moveFromSan(Position.fromFen(fen), san)?.uci;
  assert.equal(from('4k3/8/8/8/8/8/p7/4K3 b - - 0 1', 'a1=Q+'), 'a2a1q');
  assert.equal(from('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'O-O-O'), 'e1c1');
  assert.equal(from('4k3/8/8/8/8/8/4K3/R6R w - - 0 1', 'Rad1'), 'a1d1');
  assert.equal(from('4k3/8/8/8/8/8/4K3/R6R w - - 0 1', 'Rd1'), undefined, 'either rook');
  assert.equal(from('4k3/8/8/8/8/8/4K3/R6R w - - 0 1', '<b>'), undefined);
  assert.deepEqual(gameFrom({ moves: ['e4 +13', 'e5 8~6', 'Nf3'] }).moves.map(({ san, clockMs, spentMs }) => [san, clockMs, spentMs]), [['e4', null, 13_000], ['e5', 8000, null], ['Nf3', null, null]]);
  assert.deepEqual(gameFrom(null).moves, []);
  assert.deepEqual([...announcements('https://club.example/live', `<a href="https://view.livechesscloud.com/#${CUP.toUpperCase()}">`)], [[CUP, 'https://club.example/live']]);
});

test('the engine judges each played move once, and goes on as the game does', async () => {
  const searched: string[] = [];
  const analysis: AnalysisPort = {
    analyze: async ({ fen, variant }) => {
      searched.push(fen);
      return {
        fen, variant, applied: { depth: 16, movetimeMs: 500, multiPv: 2 },
        lines: [1, 2].map((multipv) => ({ multipv, evaluation: { type: 'cp' as const, value: 20 }, principalVariation: [Position.fromFen(fen).toUci(Position.fromFen(fen).legalMoves()[multipv]!)], depth: 16, nodes: 1, nps: 1, timeMs: 1 })),
      };
    },
    supportsVariant: () => true, supportsMultiPv: () => true, canSatisfyLimits: () => true,
  };
  const { h, hall: { put } } = await open(new GameReviewService({ archive: { finishedGameForReview: async () => undefined }, analysis, createMoveAssessment: createMistakePrediction }));
  const judged = async (total: number) => {
    for (let i = 0; i < 100; i++) {
      const { body } = await h.json('GET', `/v1/broadcasts/${CUP}-2/1/kinds`);
      assert.equal(body.total, total);
      if (body.kinds.length === total) return body.kinds;
      await new Promise((next) => { setTimeout(next, 5); });
    }
    throw new Error('never judged');
  };
  try {
    const first = await judged(3);
    // +0.20 for whoever is to move: after White's move that is Black, so -0.20 for White.
    assert.deepEqual(first.map(({ evaluation }: any) => evaluation), [-20, 20, -20].map((value) => ({ kind: 'cp', value })));
    const before = new Set(searched).size;
    h.clock.advance(9000);
    put(CUP, 'round-2/game-1.json', { live: true, firstMove: h.clock.now(), chess960: 518, result: null, clock: null, moves: ['e4', 'e5', 'Nf3', 'Nc6'] });
    assert.deepEqual((await judged(4)).slice(0, 3), first);
    assert.equal(new Set(searched).size, before + 1);
    h.clock.advance(9000);
    // The arbiter takes two moves back.
    put(CUP, 'round-2/game-1.json', { live: true, firstMove: h.clock.now(), chess960: 518, result: null, clock: null, moves: ['e4', 'e5', 'd4'] });
    assert.equal((await judged(3)).length, 3);
  } finally { await h.close(); }
});
