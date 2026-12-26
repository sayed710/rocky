import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GameSummary } from '../src/api/models.js';
import { createApp } from '../src/app/composition.js';
import { mountGame } from '../src/app/game-mount.js';
import { FakeSocketFactory } from './support/fake-socket.js';
import { FakeTransport, json } from './support/fake-transport.js';
import type { AuthSession } from '../src/app/auth-controller.js';
import type { AuthResponse } from '../src/api/models.js';
import { adoptGameSession } from './support/game-session.js';

class FakeElement {
  textContent = '';
  classList = new Set<string>();
  disabled = false;
  hidden = false;
  dataset: Record<string, string> = {};
  type = 'button';
  id = '';
  focused = false;
  onclick: ((event: Event) => void) | null = null;
  readonly listeners: Record<string, ((e: any) => void)[]> = {};
  readonly children: FakeElement[] = [];

  constructor(id: string = '') {
    this.id = id;
  }

  addEventListener = (type: string, fn: any) => {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  };

  removeEventListener = (type: string, fn: any) => {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter((cb) => cb !== fn);
  };

  focus = () => {
    this.focused = true;
  };

  attributes: Record<string, string> = {};
  setAttribute = (name: string, value: string): void => {
    this.attributes[name] = value;
  };
  getAttribute = (name: string): string | null => this.attributes[name] ?? null;

  appendChild = (child: FakeElement) => {
    this.children.push(child);
    return child;
  };

  removeChild = (child: FakeElement) => {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    return child;
  };

  contains = (node: FakeElement): boolean =>
    node === this || this.children.some((child) => child.contains(node));

  querySelectorAll = () => [];
  querySelector = (selector: string): FakeElement | null =>
    this.children.find((child) => selector.startsWith('.') && child.classList.has(selector.slice(1))) ?? null;
  style: Record<string, string> = {};

  click() {
    if (this.disabled) return;
    const event = new Event('click');
    this.onclick?.(event);
    this.listeners['click']?.forEach((fn) => fn(event));
  }
}

class FakeWindowEvents {
  private readonly listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener): void {
    const listeners = this.listeners.get(type) ?? new Set<EventListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  dispatchEvent(event: Event): boolean {
    const listeners = this.listeners.get(event.type);
    if (listeners) {
      for (const fn of listeners) {
        fn(event);
      }
    }
    return true;
  }
}

const GAME_ELEMENT_IDS = [
  'board',
  'status',
  'flip',
  'clock',
  'clock-white',
  'clock-black',
  'meta-connection',
  'meta-role',
  'meta-white',
  'meta-white-name',
  'meta-black',
  'meta-black-name',
  'meta-spectators',
  'meta-variant',
  'meta-time',
  'meta-live-status',
  'game-actions',
  'action-error',
  'action-offer-draw',
  'action-claim-flag',
  'action-resign',
  'action-abort',
  'confirm-resign',
  'confirm-resign-yes',
  'confirm-resign-no',
  'confirm-abort',
  'confirm-abort-yes',
  'confirm-abort-no',
  'draw-offer-received',
  'action-accept-draw',
  'action-decline-draw',
  'analysis',
  'analysis-heading',
  'analysis-run',
  'analysis-lines',
  'analysis-note',
  'analysis-error',
  'analysis-results',
  'analysis-reached',
  'analysis-limits',
] as const;

function createGameDocument(): {
  readonly doc: Document;
  readonly elements: Map<string, FakeElement>;
} {
  const elements = new Map<string, FakeElement>();
  for (const id of GAME_ELEMENT_IDS) {
    const el = new FakeElement(id);
    if (
      id === 'game-actions' ||
      id === 'action-error' ||
      id === 'confirm-resign' ||
      id === 'confirm-abort' ||
      id === 'draw-offer-received' ||
      id === 'analysis' ||
      id === 'analysis-error' ||
      id === 'analysis-reached' ||
      id === 'analysis-limits'
    ) {
      el.hidden = true;
    }
    elements.set(id, el);
  }

  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: () => new FakeElement(),
  } as unknown as Document;

  return { doc, elements };
}

function createTestApp(sockets: FakeSocketFactory, transport?: FakeTransport) {
  return createApp({
    config: {
      apiBaseUrl: 'https://api.test',
      wsUrl: 'wss://api.test/ws',
    },
    wsFactory: sockets.factory,
    httpTransport: transport ?? new FakeTransport(() => json(200, {})),
  });
}

function gameServices(app: ReturnType<typeof createTestApp>) {
  return {
    createGameSync: app.createGameSync,
    createGameOracle: app.createGameOracle,
    getAccessToken: () => app.api.session.current?.tokens.accessToken,
    client: app.api,
    i18n: app.i18n,
  };
}

for (const completedBeforeRestore of [false, true]) {
  test(`logout during initial restore suspends startup until completion (completed first: ${completedBeforeRestore})`, async () => {
    const sockets = new FakeSocketFactory();
    const app = createTestApp(sockets);
    const { doc, elements } = createGameDocument();
    let finishRestore!: (value: null) => void;
    const restorePromise = new Promise<null>((resolve) => { finishRestore = resolve; });
    const mounted = mountGame({ doc, boardEl: elements.get('board')! as unknown as HTMLElement,
      gameId: 'restore-logout', ...gameServices(app), restorePromise });
    try {
      // Canonical peer adoption allows logout while the older restore is pending.
      adoptGameSession(app.api.session, 'peer-token');
      mounted.onSessionChange({ userId: 'u1', handle: 'u1' });
      mounted.onLogoutRequested();
      app.api.session.reset(false);
      if (completedBeforeRestore) mounted.onSessionChange(null);
      assert.equal(sockets.sockets.length, 0, 'no early socket during route restoration');
      finishRestore(null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(sockets.sockets.length, completedBeforeRestore ? 1 : 0, 'restore cannot bypass an unfinished logout');
      if (!completedBeforeRestore) mounted.onSessionChange(null);
      assert.equal(sockets.sockets.length, 1, 'completed logout resumes exactly once');
      sockets.last.open();
      assert.deepEqual(sockets.last.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.t === 'join'),
        [{ t: 'join', gameId: 'restore-logout' }], 'only a fresh anonymous authorization is requested');
      assert.equal(elements.get('game-actions')!.hidden, true, 'no player privileges before authorization');
    } finally {
      finishRestore(null);
      mounted.controller.dispose(); mounted.board.dispose(); mounted.connectivity.dispose(); mounted.analysis.dispose(); app.dispose();
    }
  });
}

function ensureGameSharingElements(elements: Map<string, FakeElement>) {
  if (!elements.has('game-link-copy')) {
    const copyButton = new FakeElement();
    copyButton.classList.add('button');
    copyButton.hidden = true;
    copyButton.setAttribute('aria-disabled', 'false');
    copyButton.setAttribute('data-i18n', 'game.share.copyLink');
    elements.set('game-link-copy', copyButton);
  }
  if (!elements.has('game-link-status')) {
    const status = new FakeElement();
    status.classList.add('count');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    elements.set('game-link-status', status);
  }
  if (!elements.has('game-link-error')) {
    const error = new FakeElement();
    error.classList.add('error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    elements.set('game-link-error', error);
  }
  if (!elements.has('game-export')) {
    const gameExport = new FakeElement();
    gameExport.hidden = true;
    elements.set('game-export', gameExport);
  }
  if (!elements.has('game-pgn-download')) {
    elements.set('game-pgn-download', new FakeElement());
  }
  if (!elements.has('game-pgn-copy')) {
    const pgnCopy = new FakeElement();
    pgnCopy.hidden = true;
    elements.set('game-pgn-copy', pgnCopy);
  }
  if (!elements.has('game-pgn-status')) {
    elements.set('game-pgn-status', new FakeElement());
  }
  if (!elements.has('game-pgn-error')) {
    elements.set('game-pgn-error', new FakeElement());
  }
}

for (const scenario of [
  { role: 'white', over: false },
  { role: 'white', over: true },
  { role: 'spectator', over: false },
  { role: 'spectator', over: true },
] as const) {
  test(`mountGame preserves game link share availability and PGN gating (${scenario.role}, over: ${scenario.over})`, async () => {
    const sockets = new FakeSocketFactory();
    const app = createTestApp(sockets);
    const { doc, elements } = createGameDocument();
    ensureGameSharingElements(elements);

    const clipboardWrites: string[] = [];
    const defaultView = {
      dispatchEvent: () => true,
      location: { href: 'https://chess.test/game/share-matrix' },
      navigator: {
        clipboard: {
          writeText: async (text: string) => {
            clipboardWrites.push(text);
          },
        },
      },
    };
    Object.defineProperty(doc, 'defaultView', {
      value: defaultView,
      writable: true,
      configurable: true,
    });

    adoptGameSession(app.api.session, 'test-token');
    const mounted = mountGame({
      doc,
      boardEl: elements.get('board')! as unknown as HTMLElement,
      gameId: 'share-matrix',
      ...gameServices(app),
      token: 'test-token',
      restorePromise: Promise.resolve(null),
    });

    try {
      const copyButton = elements.get('game-link-copy')!;
      assert.equal(copyButton.hidden, false, 'link share button must be visible before joined');
      assert.equal(copyButton.getAttribute('aria-disabled'), 'false');
      assert.equal(copyButton.textContent, app.i18n.t('game.share.copyLink'));

      const sentBeforeCopy = sockets.sockets.flatMap((s) => s.sent).length;
      copyButton.click();
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      assert.equal(clipboardWrites.length, 1);
      assert.equal(clipboardWrites[0], 'https://chess.test/game/share-matrix');
      const sentAfterCopy = sockets.sockets.flatMap((s) => s.sent).length;
      assert.equal(sentAfterCopy, sentBeforeCopy, 'copying must not emit realtime commands');

      sockets.last.open();
      sockets.last.emit({
        t: 'joined',
        gameId: 'share-matrix',
        role: scenario.role,
        state: {
          gameId: 'share-matrix',
          variant: 'standard',
          players: { white: 'u1', black: 'u2' },
          timeControl: { initialMs: 600_000, incrementMs: 0, delayMs: 0, kind: 'sudden_death' },
          fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
          fenHash: 'share-matrix',
          ply: 0,
          turn: 'w',
          clock: { w: 60_000, b: 60_000 },
          turnStartedAt: null,
          status: scenario.over
            ? { over: true, result: '1-0', termination: 'resignation', winner: 'w' }
            : { over: false },
          drawOffer: null,
          moves: [],
          legalMoves: {},
          chess960StartId: null,
        },
      });

      assert.equal(copyButton.hidden, false, 'link share button must stay visible in all states and roles');
      const pgnSection = elements.get('game-export')!;
      assert.equal(pgnSection.hidden, !scenario.over, 'PGN section must be hidden when live and shown when finished');
    } finally {
      mounted.controller.dispose();
      mounted.board.dispose();
      mounted.connectivity.dispose();
      mounted.analysis.dispose();
      app.dispose();
    }
  });
}

test('mountGame isolates single-page remount lifecycle, deferred completion, and relocalizes to Arabic', async () => {
  const { doc, elements } = createGameDocument();
  ensureGameSharingElements(elements);

  let resolveWriteA!: () => void;
  const writePromiseA = new Promise<void>((resolve) => {
    resolveWriteA = resolve;
  });
  const clipboardWrites: string[] = [];
  let currentWritePromise: Promise<void> | null = writePromiseA;

  const defaultView = {
      dispatchEvent: () => true,
    location: { href: 'https://chess.test/game/game-a' },
    navigator: {
      clipboard: {
        writeText: async (text: string) => {
          clipboardWrites.push(text);
          if (currentWritePromise) {
            await currentWritePromise;
          }
        },
      },
    },
  };
  Object.defineProperty(doc, 'defaultView', {
    value: defaultView,
    writable: true,
    configurable: true,
  });

  const socketsA = new FakeSocketFactory();
  const appA = createTestApp(socketsA);
  adoptGameSession(appA.api.session, 'token-a');
  const mountedA = mountGame({
    doc,
    boardEl: elements.get('board')! as unknown as HTMLElement,
    gameId: 'game-a',
    ...gameServices(appA),
    token: 'token-a',
    restorePromise: Promise.resolve(null),
  });

  const copyButton = elements.get('game-link-copy')!;
  const statusEl = elements.get('game-link-status')!;

  try {
    copyButton.click();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(clipboardWrites.length, 1);
    assert.equal(clipboardWrites[0], 'https://chess.test/game/game-a');
  } finally {
    mountedA.controller.dispose();
    mountedA.board.dispose();
    mountedA.connectivity.dispose();
    mountedA.analysis.dispose();
    appA.dispose();
  }

  defaultView.location.href = 'https://chess.test/game/game-b';
  currentWritePromise = null;
  statusEl.textContent = '';

  const socketsB = new FakeSocketFactory();
  const appB = createTestApp(socketsB);
  adoptGameSession(appB.api.session, 'token-b');
  const mountedB = mountGame({
    doc,
    boardEl: elements.get('board')! as unknown as HTMLElement,
    gameId: 'game-b',
    ...gameServices(appB),
    token: 'token-b',
    restorePromise: Promise.resolve(null),
  });

  try {
    resolveWriteA();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(statusEl.textContent, '', 'late resolution of game A write must not alter game B status');

    copyButton.click();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(clipboardWrites.length, 2);
    assert.equal(clipboardWrites[1], 'https://chess.test/game/game-b');
    assert.equal(statusEl.textContent, appB.i18n.t('game.share.copied'));

    appB.i18n.setLocale('ar');
    assert.equal(copyButton.textContent, appB.i18n.t('game.share.copyLink'));
    assert.equal(copyButton.textContent, 'نسخ رابط المباراة');
  } finally {
    mountedB.controller.dispose();
    mountedB.board.dispose();
    mountedB.connectivity.dispose();
    mountedB.analysis.dispose();
    appB.dispose();
  }
});

test('mountGame clock updates preserve colour labels and update only the time spans', () => {
  for (const labels of [['White', 'Black'], ['الأبيض', 'الأسود']]) {
    const sockets = new FakeSocketFactory();
    const app = createTestApp(sockets);
    const { doc, elements } = createGameDocument();
    const clocks = elements.get('clock')!;
    const sides = ['clock-white', 'clock-black'].map((id, index) => {
      const side = elements.get(id)!;
      const label = new FakeElement();
      label.classList.add('clock-label');
      label.textContent = labels[index]!;
      const time = new FakeElement();
      time.classList.add('clock-time');
      time.textContent = '10:00';
      side.appendChild(label);
      side.appendChild(time);
      clocks.appendChild(side);
      return { side, label, time };
    });
    const mounted = mountGame({
      doc, boardEl: elements.get('board')! as unknown as HTMLElement,
      gameId: 'clock-labels', ...gameServices(app), token: 'test-token',
      restorePromise: Promise.resolve(null),
    });
    try {
      sockets.last.open();
      for (const clock of [{ w: 64_000, b: 58_000 }, { w: 62_000, b: 57_000 }]) {
        sockets.last.emit({
          t: 'joined', gameId: 'clock-labels', role: 'white',
          state: {
            gameId: 'clock-labels', variant: 'standard', players: { white: 'u1', black: 'u2' },
            timeControl: { initialMs: 600_000, incrementMs: 0, delayMs: 0, kind: 'sudden_death' },
            fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
            fenHash: 'clock-labels', ply: 0, turn: 'w', clock, turnStartedAt: null,
            status: { over: false }, drawOffer: null, moves: [], legalMoves: {}, chess960StartId: null,
          },
        });
        assert.deepEqual(sides.map(({ time }) => time.textContent),
          clock.w === 64_000 ? ['1:04', '0:58'] : ['1:02', '0:57']);
        assert.deepEqual(clocks.children, sides.map(({ side }) => side));
        assert.equal(clocks.textContent, '', 'clock updates must not replace the clocks group');
        sides.forEach(({ side, label, time }, index) => {
          assert.deepEqual(side.children, [label, time]);
          assert.equal(label.textContent, labels[index]);
          assert.equal(side.textContent, '', 'clock updates must not replace the labelled container');
        });
      }
    } finally {
      mounted.controller.dispose();
      mounted.board.dispose();
      mounted.connectivity.dispose();
      app.dispose();
    }
  }
});

test('withdrawn draw controls return focus to game status only when they contain focus', () => {
  for (const focusedId of ['action-decline-draw', 'action-accept-draw', 'board']) {
    const sockets = new FakeSocketFactory();
    const app = createTestApp(sockets);
    const { doc, elements } = createGameDocument();
    const drawControls = elements.get('draw-offer-received')!;
    drawControls.appendChild(elements.get('action-accept-draw')!);
    drawControls.appendChild(elements.get('action-decline-draw')!);
    const mounted = mountGame({
      doc, boardEl: elements.get('board')! as unknown as HTMLElement,
      gameId: 'draw-focus', ...gameServices(app), token: 'test-token',
      restorePromise: Promise.resolve(null),
    });
    try {
      sockets.last.open();
      const state = {
        gameId: 'draw-focus', variant: 'standard', players: { white: 'u1', black: 'u2' },
        timeControl: { initialMs: 600_000, incrementMs: 0, delayMs: 0, kind: 'sudden_death' },
        fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        fenHash: 'draw-focus', ply: 0, turn: 'w', clock: { w: 600_000, b: 600_000 },
        turnStartedAt: null, status: { over: false }, moves: [], legalMoves: {}, chess960StartId: null,
      };
      sockets.last.emit({ t: 'joined', gameId: 'draw-focus', role: 'white', state: { ...state, drawOffer: 'b' } });
      assert.equal(drawControls.hidden, false);
      Object.defineProperty(doc, 'activeElement', { value: elements.get(focusedId) });
      sockets.last.emit({ t: 'joined', gameId: 'draw-focus', role: 'white', state: { ...state, drawOffer: null } });
      assert.equal(drawControls.hidden, true);
      assert.equal(elements.get('status')!.focused, focusedId !== 'board');
    } finally {
      mounted.controller.dispose();
      mounted.board.dispose();
      mounted.connectivity.dispose();
      app.dispose();
    }
  }
});

test('mountGame renders canonical chess960 start ID label suffix and rejects out-of-range IDs', () => {
  for (const { id, hasSuffix } of [
    { id: -1, hasSuffix: false },
    { id: 960, hasSuffix: false },
    { id: 0, hasSuffix: true },
    { id: 959, hasSuffix: true },
  ]) {
    const sockets = new FakeSocketFactory();
    const app = createTestApp(sockets);
    const { doc, elements } = createGameDocument();
    const variantEl = elements.get('meta-variant')!;
    const mounted = mountGame({
      doc,
      boardEl: elements.get('board')! as unknown as HTMLElement,
      gameId: 'mount-label',
      ...gameServices(app),
      token: 'test-token',
      restorePromise: Promise.resolve(null),
    });
    try {
      sockets.last.open();
      sockets.last.emit({
        t: 'joined',
        gameId: 'mount-label',
        role: 'white',
        state: {
          gameId: 'mount-label',
          variant: 'chess960',
          players: { white: 'u1', black: 'u2' },
          timeControl: { initialMs: 600_000, incrementMs: 0, delayMs: 0, kind: 'sudden_death' },
          fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
          fenHash: 'h0',
          ply: 0,
          turn: 'w',
          clock: { w: 600_000, b: 600_000 },
          turnStartedAt: null,
          status: { over: false },
          drawOffer: null,
          moves: [],
          legalMoves: {},
          chess960StartId: id,
        },
      });
      if (hasSuffix) {
        assert.equal(variantEl.textContent?.endsWith(`· #${id}`), true, `expected #${id} suffix`);
      } else {
        assert.equal(variantEl.textContent?.includes('#'), false, `invalid id ${id} must not render suffix`);
        assert.equal(variantEl.textContent, 'Chess960');
      }
    } finally {
      mounted.controller.dispose();
      mounted.board.dispose();
      mounted.connectivity.dispose();
      app.dispose();
    }
  }
});

test('mountGame opens WebSocket immediately when token is provided', () => {
  const sockets = new FakeSocketFactory();
  const app = createTestApp(sockets);
  adoptGameSession(app.api.session, 'test-token');
  const { doc, elements } = createGameDocument();
  const boardEl = elements.get('board')! as unknown as HTMLElement;

  const mounted = mountGame({
    doc,
    boardEl,
    gameId: 'g-test-1',
    ...gameServices(app),
    token: 'test-token',
    restorePromise: Promise.resolve(null),
  });

  assert.equal(sockets.sockets.length, 1);
  sockets.last.open();
  assert.deepEqual(sockets.last.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.t === 'join'), {
    t: 'join',
    gameId: 'g-test-1',
    token: 'test-token',
  });
  assert.ok(mounted.board);
  assert.ok(mounted.controller);
  assert.ok(mounted.connectivity);
  mounted.controller.dispose();
  mounted.board.dispose();
  mounted.connectivity.dispose();
  app.dispose();
});

test('mountGame waits for restorePromise when token is omitted and starts spectator or authenticated socket', async () => {
  const sockets = new FakeSocketFactory();
  const app = createTestApp(sockets);
  const { doc, elements } = createGameDocument();
  const boardEl = elements.get('board')! as unknown as HTMLElement;

  let resolveRestore!: (session: AuthSession | null) => void;
  const restorePromise = new Promise<AuthSession | null>((resolve) => {
    resolveRestore = resolve;
  });

  const mounted = mountGame({
    doc,
    boardEl,
    gameId: 'g-test-2',
    ...gameServices(app),
    restorePromise,
  });

  assert.equal(sockets.sockets.length, 0);

  const authResponse: AuthResponse = {
    user: {
      id: 'u1',
      handle: 'player1',
      country: null,
      createdAt: '2026-01-01T00:00:00Z',
      roles: ['user'],
    },
    tokens: {
      accessToken: 'restored-token',
      tokenType: 'Bearer',
      expiresIn: 300,
      refreshExpiresAt: '2026-01-01T01:00:00Z',
    },
  };
  app.api.session.adopt(authResponse);
  resolveRestore({ handle: 'player1', userId: 'u1' });

  await restorePromise;
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(sockets.sockets.length, 1);
  sockets.last.open();
  assert.deepEqual(sockets.last.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.t === 'join'), {
    t: 'join',
    gameId: 'g-test-2',
    token: 'restored-token',
  });
  mounted.controller.dispose();
  mounted.board.dispose();
  mounted.connectivity.dispose();
  app.dispose();
});

test('mountGame starts socket even if restorePromise rejects', async () => {
  const sockets = new FakeSocketFactory();
  const app = createTestApp(sockets);
  const { doc, elements } = createGameDocument();
  const boardEl = elements.get('board')! as unknown as HTMLElement;

  let rejectRestore!: (err: Error) => void;
  const restorePromise = new Promise<AuthSession | null>((_, reject) => {
    rejectRestore = reject;
  });

  const mounted = mountGame({
    doc,
    boardEl,
    gameId: 'g-test-3',
    ...gameServices(app),
    restorePromise,
  });

  assert.equal(sockets.sockets.length, 0);

  rejectRestore(new Error('session expired'));

  await restorePromise.catch(() => null);
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(sockets.sockets.length, 1);
  sockets.last.open();
  assert.deepEqual(sockets.last.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.t === 'join'), {
    t: 'join',
    gameId: 'g-test-3',
  });
  mounted.controller.dispose();
  mounted.board.dispose();
  mounted.connectivity.dispose();
  app.dispose();
});

test('disposing connectivity before restorePromise settles prevents delayed socket start', async () => {
  const sockets = new FakeSocketFactory();
  const app = createTestApp(sockets);
  const { doc, elements } = createGameDocument();
  const boardEl = elements.get('board')! as unknown as HTMLElement;

  let resolveRestore!: (session: AuthSession | null) => void;
  const restorePromise = new Promise<AuthSession | null>((resolve) => {
    resolveRestore = resolve;
  });

  const mounted = mountGame({
    doc,
    boardEl,
    gameId: 'g-test-4',
    ...gameServices(app),
    restorePromise,
  });

  assert.equal(sockets.sockets.length, 0);

  mounted.connectivity.dispose();

  resolveRestore(null);
  await restorePromise;
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(sockets.sockets.length, 0);
  mounted.controller.dispose();
  mounted.board.dispose();
  app.dispose();
});

test('connectivity registers and unregisters window online and offline listeners', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const browserEvents = new FakeWindowEvents();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browserEvents });

  try {
    const sockets = new FakeSocketFactory();
    const app = createTestApp(sockets);
    const { doc, elements } = createGameDocument();
    const boardEl = elements.get('board')! as unknown as HTMLElement;

    const mounted = mountGame({
      doc,
      boardEl,
      gameId: 'g-test-5',
      ...gameServices(app),
      token: 'tok-5',
      restorePromise: Promise.resolve(null),
    });

    assert.equal(browserEvents.listenerCount('offline'), 1);
    assert.equal(browserEvents.listenerCount('online'), 1);

    sockets.last.open();
    browserEvents.dispatchEvent(new Event('offline'));
    assert.deepEqual(sockets.last.closed, { code: 4001, reason: 'network-offline' });

    browserEvents.dispatchEvent(new Event('online'));
    assert.equal(sockets.sockets.length, 2, 'online retries without waiting for reconnect backoff');

    mounted.connectivity.dispose();

    assert.equal(browserEvents.listenerCount('offline'), 0);
    assert.equal(browserEvents.listenerCount('online'), 0);

    mounted.controller.dispose();
    mounted.board.dispose();
    app.dispose();
  } finally {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
});

test('action buttons and confirmations wiring and focus behavior', () => {
  const sockets = new FakeSocketFactory();
  const app = createTestApp(sockets);
  const { doc, elements } = createGameDocument();
  const boardEl = elements.get('board')! as unknown as HTMLElement;

  const mounted = mountGame({
    doc,
    boardEl,
    gameId: 'g-test-6',
    ...gameServices(app),
    token: 'tok-6',
    restorePromise: Promise.resolve(null),
  });

  const btnResign = elements.get('action-resign')!;
  const confirmResign = elements.get('confirm-resign')!;
  const confirmResignYes = elements.get('confirm-resign-yes')!;
  const confirmResignNo = elements.get('confirm-resign-no')!;

  btnResign.click();
  assert.equal(btnResign.hidden, true);
  assert.equal(confirmResign.hidden, false);
  assert.equal(confirmResignYes.disabled, false);
  assert.equal(confirmResignNo.disabled, false);
  assert.equal(confirmResignYes.focused, true);

  confirmResignNo.click();
  assert.equal(confirmResign.hidden, true);
  assert.equal(btnResign.hidden, false);
  assert.equal(btnResign.focused, true);

  const btnAbort = elements.get('action-abort')!;
  const confirmAbort = elements.get('confirm-abort')!;
  const confirmAbortYes = elements.get('confirm-abort-yes')!;
  const confirmAbortNo = elements.get('confirm-abort-no')!;

  btnAbort.click();
  assert.equal(btnAbort.hidden, true);
  assert.equal(confirmAbort.hidden, false);
  assert.equal(confirmAbortYes.disabled, false);
  assert.equal(confirmAbortNo.disabled, false);
  assert.equal(confirmAbortYes.focused, true);

  confirmAbortNo.click();
  assert.equal(confirmAbort.hidden, true);
  assert.equal(btnAbort.hidden, false);
  assert.equal(btnAbort.focused, true);

  for (const [id, method] of [
    ['action-accept-draw', 'acceptDraw'],
    ['action-decline-draw', 'declineDraw'],
  ] as const) {
    const status = elements.get('status')!;
    mounted.controller[method] = () => false;
    status.focused = false;
    elements.get(id)!.disabled = false;
    elements.get(id)!.click();
    assert.equal(status.focused, false, 'a refused action must not move focus');
    mounted.controller[method] = () => true;
    elements.get(id)!.click();
    assert.equal(status.focused, true, 'browse-mode activation must focus game status');
  }

  mounted.controller.dispose();
  mounted.board.dispose();
  mounted.connectivity.dispose();
  app.dispose();
});

test('disposing and remounting does not stack persistent game action handlers', () => {
  const sockets = new FakeSocketFactory();
  const { doc, elements } = createGameDocument();
  const boardEl = elements.get('board')! as unknown as HTMLElement;

  const firstApp = createTestApp(sockets);
  const first = mountGame({
    doc,
    boardEl,
    gameId: 'g-test-first',
    ...gameServices(firstApp),
    token: 'tok-first',
    restorePromise: Promise.resolve(null),
  });
  let firstCalls = 0;
  first.controller.offerDraw = (): boolean => {
    firstCalls += 1;
    return true;
  };
  first.controller.dispose();
  first.board.dispose();
  first.connectivity.dispose();
  firstApp.dispose();

  const secondApp = createTestApp(sockets);
  const second = mountGame({
    doc,
    boardEl,
    gameId: 'g-test-second',
    ...gameServices(secondApp),
    token: 'tok-second',
    restorePromise: Promise.resolve(null),
  });
  let secondCalls = 0;
  second.controller.offerDraw = (): boolean => {
    secondCalls += 1;
    return true;
  };

  elements.get('action-offer-draw')!.click();

  assert.equal(firstCalls, 0, 'the disposed route must not retain its click handler');
  assert.equal(secondCalls, 1, 'the active route owns exactly one click handler');

  second.controller.dispose();
  second.board.dispose();
  second.connectivity.dispose();
  secondApp.dispose();
});

test('the clock highlight follows the side to move and clears when the game ends', () => {
  const sockets = new FakeSocketFactory();
  const app = createTestApp(sockets);
  const { doc, elements } = createGameDocument();
  const mounted = mountGame({
    doc, boardEl: elements.get('board')! as unknown as HTMLElement,
    gameId: 'clock-turn', ...gameServices(app), token: 'test-token',
    restorePromise: Promise.resolve(null),
  });
  const active = () => ['clock-white', 'clock-black'].map((id) => elements.get(id)!.getAttribute('data-active'));
  const join = (turn: 'w' | 'b', status: object) => sockets.last.emit({
    t: 'joined', gameId: 'clock-turn', role: 'white',
    state: {
      gameId: 'clock-turn', variant: 'standard', players: { white: 'u1', black: 'u2' },
      timeControl: { initialMs: 600_000, incrementMs: 0, delayMs: 0, kind: 'sudden_death' },
      fen: `rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR ${turn} KQkq - 0 1`,
      fenHash: 'clock-turn', ply: 0, turn, clock: { w: 60_000, b: 60_000 }, turnStartedAt: null,
      status, drawOffer: null, moves: [], legalMoves: {}, chess960StartId: null,
    },
  });
  try {
    sockets.last.open();
    join('w', { over: false });
    assert.deepEqual(active(), ['true', 'false']);
    join('b', { over: false });
    assert.deepEqual(active(), ['false', 'true']);
    join('b', { over: true, result: '1-0', reason: 'resignation' });
    assert.deepEqual(active(), ['false', 'false']);
  } finally {
    mounted.controller.dispose();
    mounted.board.dispose();
    mounted.connectivity.dispose();
    mounted.analysis.dispose();
    app.dispose();
  }
});

for (const [name, endedMinutesAgo, offered] of [['just finished', 1, true], ['archived', 60, false], ['left', 1, false]] as const) {
  test(`game lookup answer on a ${name} game: rematch ${offered ? 'offered' : 'not offered'}`, async () => {
    const sockets = new FakeSocketFactory();
    const app = createTestApp(sockets);
    const { doc, elements } = createGameDocument();
    let named = 0;
    elements.set('game-rematch', new FakeElement('game-rematch'));
    for (const id of ['player-white', 'player-black']) {
      elements.set(id, Object.assign(new FakeElement(id), { replaceChildren: (...names: unknown[]) => { named += names.length; } }));
    }
    let answer: (info: GameSummary) => void = () => {};
    app.api.games.byId = () => new Promise((resolve) => { answer = resolve; });
    const mounted = mountGame({
      doc, boardEl: elements.get('board')! as unknown as HTMLElement,
      gameId: 'ended', ...gameServices(app), token: 'test-token',
      restorePromise: Promise.resolve(null),
    });
    try {
      sockets.last.open();
      sockets.last.emit({
        t: 'joined', gameId: 'ended', role: 'white',
        state: {
          gameId: 'ended', variant: 'standard', players: { white: 'u1', black: 'u2' },
          timeControl: { initialMs: 600_000, incrementMs: 0, delayMs: 0, kind: 'sudden_death' },
          fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
          fenHash: 'ended', ply: 0, turn: 'w', clock: { w: 60_000, b: 60_000 }, turnStartedAt: null,
          status: { over: true, result: '1-0', reason: 'resignation' }, drawOffer: null, moves: [], legalMoves: {}, chess960StartId: null,
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      if (name === 'left') mounted.analysis.dispose();
      answer({
        whiteHandle: 'alice', blackHandle: 'bob', whiteRating: null, blackRating: null, rated: false,
        endedAt: new Date(Date.now() - endedMinutesAgo * 60_000).toISOString(),
      } as unknown as GameSummary);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(elements.get('game-rematch')!.hidden, !offered);
      assert.equal(named > 0, name !== 'left', 'a screen already left names nobody');
    } finally {
      mounted.controller.dispose();
      mounted.board.dispose();
      mounted.connectivity.dispose();
      mounted.analysis.dispose();
      app.dispose();
    }
  });
}
