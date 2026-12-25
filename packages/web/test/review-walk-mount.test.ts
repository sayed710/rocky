/** Explain, Best and Retry on a finished game's real board, with the network and socket recorded. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app/composition.js';
import { mountGame } from '../src/app/game-mount.js';
import type { GameReviewMove, GameReviewResponse } from '../src/api/models.js';
import { AsyncTransport, createGameDocument, makeFinishedState } from './support/analysis-fixtures.js';
import { createFakeDoc } from './support/localization-dom.js';
import type { FakeElement } from './support/localization-dom.js';
import { FakeSocketFactory } from './support/fake-socket.js';
import { json } from './support/fake-transport.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const FINAL = 'rnbqkbnr/1ppppppp/p7/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

const E4: GameReviewMove = {
  ply: 1, san: 'e4', move: 'e2e4', fenBefore: START, classification: 'good',
  assessment: {
    fen: START, variant: 'standard', move: 'e2e4', classification: 'ok',
    before: { evalKind: 'cp', evalValue: 20, evalLabel: '+0.20' },
    after: { kind: 'evaluation', evalKind: 'cp', evalValue: 10, evalLabel: '+0.10' },
    centipawnLoss: 10, bestMove: 'e2e4', bestLine: ['e2e4'], depth: 16,
  },
};
const A6: GameReviewMove = {
  ply: 2, san: 'a6', move: 'a7a6', fenBefore: AFTER_E4, classification: 'mistake', winBefore: 0.5, winAfter: 0.3,
  assessment: {
    ...E4.assessment, fen: AFTER_E4, move: 'a7a6', classification: 'mistake',
    after: { kind: 'evaluation', evalKind: 'cp', evalValue: -130, evalLabel: '-1.30' },
    centipawnLoss: 150, bestMove: 'e7e5', bestLine: ['e7e5', 'g1f3', 'b8c6'],
  },
};
const REVIEW: GameReviewResponse = {
  gameId: 'g-test-1', variant: 'standard', playerColor: 'white', result: '1-0', termination: 'checkmate',
  moves: [E4, A6], isPartial: false, totalPlayerMoves: 2, analyzedPlayerMoves: 2,
  summary: { brilliant: 0, great: 0, best: 0, excellent: 0, good: 1, book: 0, inaccuracy: 0, mistake: 1, miss: 0, blunder: 0, missed_win: 0 },
};

/** The shared game document, with a DOM rich enough for the guide and for clicks on the board. */
function reviewDocument() {
  const { elements } = createGameDocument();
  const rich = createFakeDoc() as unknown as Record<string, unknown> & { activeElement?: FakeElement };
  const make = rich['createElement'] as (tag: string) => FakeElement;
  const create = (tag: string): FakeElement => {
    const node = make(tag);
    const style: Record<string, unknown> = {};
    style['setProperty'] = (name: string, value: string) => { style[name] = value; };
    return Object.assign(node, { style });
  };
  const own = new Map(['board', 'review-guide', 'game-review-moves'].map((id) => {
    const node = create('div');
    node.id = id;
    return [id, node] as const;
  }));
  for (const [id, node] of own) Object.defineProperty(node, 'childElementCount', { get: () => own.get(id)!.children.length });
  const keys = new Set<(event: unknown) => void>();
  const doc = Object.assign(rich, {
    createElement: create,
    createElementNS: (_ns: string, tag: string) => create(tag),
    getElementById: (id: string) => own.get(id) ?? elements.get(id) ?? null,
    addEventListener: (type: string, fn: (event: unknown) => void) => { if (type === 'keydown') keys.add(fn); },
    removeEventListener: (type: string, fn: (event: unknown) => void) => { if (type === 'keydown') keys.delete(fn); },
  });
  return { doc: doc as unknown as Document, elements, own, keys, focused: () => rich.activeElement };
}

async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 40; turn += 1) {
    if (condition()) return;
    await Promise.resolve();
  }
  assert.fail('condition did not become true');
}

async function setup() {
  const page = reviewDocument();
  const transport = new AsyncTransport((request) => {
    if (request.url.endsWith('/v1/capabilities')) return json(200, { capabilities: { gameReview: true }, gameReviewVariants: ['standard'] });
    if (new URL(request.url).pathname.endsWith('/review')) return json(200, REVIEW);
    return json(404, {});
  });
  const sockets = new FakeSocketFactory();
  const app = createApp({ config: { apiBaseUrl: 'https://api.test', wsUrl: 'wss://api.test/ws' }, httpTransport: transport, wsFactory: sockets.factory });
  app.api.session.adopt({
    user: { id: 'user-1', handle: 'alice', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
    tokens: { accessToken: 'token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
  });
  const board = page.own.get('board')!;
  const mounted = mountGame({
    doc: page.doc, boardEl: board as unknown as HTMLElement, gameId: 'g-test-1',
    createGameSync: app.createGameSync, createGameOracle: app.createGameOracle, getAccessToken: () => 'token',
    client: app.api, token: 'token', initialSessionId: 'user-1', restorePromise: Promise.resolve(null), i18n: app.i18n,
  });
  sockets.last.open();
  sockets.last.emit({ t: 'joined', gameId: 'g-test-1', role: 'white', state: { ...makeFinishedState(FINAL), gameId: 'g-test-1' } });
  await until(() => page.elements.get('game-review-run')!.disabled === false);
  page.elements.get('game-review-run')!.click();
  const rows = page.own.get('game-review-moves')!;
  await until(() => rows.children.length === 2);
  const guide = page.own.get('review-guide')!;
  const button = (name: string): FakeElement => {
    const found = guide.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === name);
    assert.ok(found, `no "${name}" button`);
    return found;
  };
  // The gateway would refuse a move in a finished game; none may even be attempted.
  const attempts: string[] = [];
  mounted.controller.submitMove = (uci) => { attempts.push(uci); return null; };
  const sent = { http: transport.calls.length, ws: sockets.last.sent.length };
  return {
    ...page, app, mounted, board, guide, rows, button, socket: sockets.last,
    /** Click a square on the unflipped 512px board. */
    tap(square: string) {
      board.dispatchEvent({ type: 'click', clientX: (square.charCodeAt(0) - 97) * 64 + 32, clientY: (8 - Number(square[1])) * 64 + 32 });
    },
    holds: (square: string) => new RegExp(`data-square="${square}"[^>]*>(?:<span class="cb-coordinate[^<]*</span>)*<span class="cb-piece`).test(board.innerHTML),
    said: () => guide.querySelector('.rg-lab')!.querySelectorAll('p').at(-1)!.textContent,
    assertNothingSent() {
      assert.deepEqual(attempts, []);
      assert.equal(transport.calls.length, sent.http, 'no HTTP request');
      assert.equal(sockets.last.sent.length, sent.ws, 'no socket command');
      assert.equal(mounted.controller.fen, FINAL, 'the real game keeps its final position');
    },
    dispose() {
      mounted.analysis.dispose();
      mounted.connectivity.dispose();
      mounted.controller.dispose();
      app.dispose();
    },
  };
}

test('Start visits the key moments and ends on the summary with the final position', async () => {
  const g = await setup();
  try {
    assert.equal(g.elements.get('game-review-summary')!.hidden, true, 'the flat counts would repeat the summary');
    assert.equal(g.guide.querySelector('.rs')!.hidden, false);
    g.button('Start review').click();
    assert.equal(g.rows.children[1]!.getAttribute('aria-current'), 'step', 'the quiet first move is no stop');
    assert.equal(g.guide.querySelector('.rs')!.hidden, true);
    assert.match(g.guide.querySelector('.rg-title')!.textContent, /1 \/ 1/);
    assert.match(g.guide.querySelector('.rg-coach')!.textContent, /Black was equal and is now worse\./);
    assert.match(g.focused()!.className, /rg-next/);
    g.button('Summary').click();
    assert.equal(g.guide.querySelector('.rs')!.hidden, false);
    assert.ok(g.holds('a6'));
    assert.ok(g.focused() === g.button('Start review'));
  } finally { g.dispose(); }
});

test('Explain steps through the engine line and gives the reviewed move back', async () => {
  const g = await setup();
  try {
    g.button('Start review').click();
    const reviewed = g.board.innerHTML;
    g.button('Explain').click();
    assert.ok(g.holds('e5') && !g.holds('a6'), 'the first step is on the board at once');
    assert.equal(g.button('Previous step').disabled, true);
    assert.ok(g.focused() === g.button('Done'), 'the line plays by itself');
    g.button('Next step').click();
    assert.ok(g.holds('f3'));
    assert.match(g.said(), /Nf3.*2 \/ 3/);
    assert.deepEqual(g.guide.querySelector('.rg-line')!.children.map((n) => n.getAttribute('aria-current')), [null, 'step', null]);
    g.button('Next step').click();
    assert.equal(g.button('Next step').disabled, true);
    g.button('Done').click();
    assert.equal(g.board.innerHTML, reviewed);
    assert.ok(g.focused() === g.button('Explain'));
    g.assertNothingSent();
  } finally { g.dispose(); }
});

test('Best toggles, and another move ends it', async () => {
  const g = await setup();
  try {
    g.button('Start review').click();
    const reviewed = g.board.innerHTML;
    g.button('Best').click();
    assert.equal(g.button('Best').getAttribute('aria-pressed'), 'true');
    assert.ok(g.holds('e5'));
    assert.match(g.said(), /★.*e5.*-0\.20/);
    g.button('Best').click();
    assert.equal(g.button('Best').getAttribute('aria-pressed'), 'false');
    assert.equal(g.board.innerHTML, reviewed);
    g.button('Best').click();
    g.rows.children[0]!.click();
    assert.equal(g.guide.querySelector('.rg-lab')!.hidden, true);
    assert.equal(g.button('Best').hidden, true, 'nothing better than e4 to show');
    assert.equal(g.button('Retry').hidden, true);
    assert.equal(g.button('Explain').hidden, false);
    assert.ok(g.holds('e4') && !g.holds('e5'));
  } finally { g.dispose(); }
});

test('Retry takes a wrong move back, hints, accepts the best move and sends nothing', async () => {
  const g = await setup();
  try {
    g.button('Start review').click();
    g.tap('b8');
    g.tap('c6');
    assert.equal(g.holds('c6'), false, 'the reviewed board takes no moves');
    g.button('Retry').click();
    assert.ok(g.holds('a7') && g.holds('e7'), 'the position before the move');
    assert.doesNotMatch(g.elements.get('status')!.children.map((n) => n.textContent).join(''), /e7e5/);
    g.tap('e4');
    g.tap('e5');
    assert.equal(g.holds('e5'), false, 'the other side’s pieces stay put');
    g.tap('b8');
    g.tap('c6');
    assert.equal(g.holds('c6'), false);
    assert.match(g.said(), /Nc6.*Try again/);
    g.button('Hint').click();
    assert.match(g.said(), /pawn on .*e7/);
    g.button('Hint').click();
    assert.match(g.said(), /Play .*e5/);
    assert.ok(g.focused() === g.button('Leave'));
    g.tap('e7');
    g.tap('e5');
    assert.ok(g.holds('e5') && !g.holds('e7'));
    assert.match(g.said(), /★.*e5.*Correct/);
    g.tap('g8');
    g.tap('f6');
    assert.equal(g.holds('f6'), false, 'input closes with the answer');
    g.button('Done').click();
    assert.ok(g.holds('a6'));
    g.assertNothingSent();
  } finally { g.dispose(); }
});

test('Escape, a server update and leaving the route each give the board back', async () => {
  const g = await setup();
  try {
    g.button('Start review').click();
    const reviewed = g.board.innerHTML;
    const press = () => [...g.keys].forEach((fn) => fn({ key: 'Escape', defaultPrevented: false, preventDefault() {} }));
    const idle = g.keys.size;
    g.button('Retry').click();
    press();
    assert.equal(g.board.innerHTML, reviewed);
    assert.ok(g.focused() === g.button('Retry'));
    assert.equal(g.keys.size, idle, 'the key listener goes with the action');

    g.button('Retry').click();
    g.socket.emit({ t: 'state', gameId: 'g-test-1', state: makeFinishedState(AFTER_E4, 2) });
    assert.equal(g.keys.size, idle);
    g.tap('e7');
    g.tap('e5');
    assert.equal(g.holds('e5'), false, 'a refreshed game takes no practice move');

    g.button('Start review').click();
    g.button('Retry').click();
    g.mounted.connectivity.dispose();
    assert.equal(g.keys.size, 0);
    g.tap('e7');
    g.tap('e5');
    assert.equal(g.holds('e5'), false);
  } finally { g.dispose(); }
});

test('changing the language ends the action on the reviewed move', async () => {
  const g = await setup();
  try {
    g.button('Start review').click();
    g.button('Explain').click();
    g.app.i18n.setLocale('ar');
    assert.equal(g.guide.querySelector('.rg-lab')!.hidden, true);
    assert.ok(g.holds('a6') && !g.holds('e5'));
    assert.equal(g.button('اشرح').hidden, false);
  } finally { g.dispose(); }
});

test('the arrow keys step through the review, and Escape is only for an open action', async () => {
  const g = await setup();
  try {
    const press = (key: string, target?: unknown) => [...g.keys].forEach((fn) => fn({ key, target, defaultPrevented: false, preventDefault() {} }));
    press('ArrowRight');
    assert.ok(g.holds('e4') && !g.holds('a6'));
    press('ArrowRight');
    assert.ok(g.holds('a6'));
    press('ArrowLeft');
    assert.ok(!g.holds('a6'));
    press('ArrowRight', { closest: () => ({}) });
    assert.ok(!g.holds('a6'), 'a field keeps its own arrow keys');
    press('Escape');
    assert.equal(g.rows.children[0]!.getAttribute('aria-current'), 'step');
    g.assertNothingSent();
  } finally { g.dispose(); }
});

test('every move in the list wears its grade, quiet ones too', async () => {
  const g = await setup();
  try {
    const marks = g.rows.children.map((row) => row.querySelector('.grade-mark')?.getAttribute('data-grade'));
    assert.deepEqual(marks, ['good', 'mistake']);
  } finally { g.dispose(); }
});
