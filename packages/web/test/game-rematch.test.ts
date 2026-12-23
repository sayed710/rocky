import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENGINE_BOT_USER_IDS } from '@chess-platform/game';
import {
  REMATCH_WINDOW_MS, mountGameRematch, type RematchGame, type RematchOptions,
} from '../src/app/game-rematch.js';
import type { CreateBotGameRequest, CreateSeekRequest, SeekView } from '../src/api/models.js';
import { HttpError, NetworkError } from '../src/net/errors.js';
import { FakeElement } from './support/analysis-fixtures.js';
import { createTestI18n } from './support/localization-dom.js';

const TIME = { kind: 'increment', initialMs: 300_000, incrementMs: 3_000, delayMs: 0 } as const;
const GAME: RematchGame = {
  finished: true, myColor: 'w', players: { white: 'me', black: 'them' }, variant: 'standard', timeControl: TIME,
};
const INFO = { whiteHandle: 'alice', whiteRating: null, blackHandle: 'bob', blackRating: null, rated: true };
const IDS = ['game-rematch', 'rematch-status', 'rematch-offer', 'rematch-cancel', 'rematch-accept', 'rematch-decline', 'rematch-error', 'new-opponent'];

const seek = (over: Partial<SeekView>): SeekView => ({
  id: 'b', creatorId: 'me', creatorHandle: 'alice', creatorRating: null, recipientHandle: 'bob', variant: 'standard',
  speed: 'blitz', timeControl: TIME, rated: true, color: 'black', minRating: null, maxRating: null,
  createdAt: '', gameId: null, acceptedAt: null, ...over,
});
const incoming = (over: Partial<SeekView> = {}): SeekView =>
  seek({ id: 'a', creatorId: 'them', creatorHandle: 'bob', recipientHandle: 'alice', color: 'white', ...over });
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function setup(over: Partial<RematchOptions> = {}, game: RematchGame = GAME) {
  const elements = new Map(IDS.map((id) => [id, new FakeElement(id)]));
  const doc = { getElementById: (id: string) => elements.get(id) ?? null } as unknown as Document;
  const server = { seeks: [] as SeekView[], failList: false };
  const log = { created: [] as CreateSeekRequest[], cancelled: [] as string[], accepted: [] as string[], bots: [] as CreateBotGameRequest[], opened: [] as string[], lobby: 0 };
  const saved = { id: null as string | null };
  let tick: (() => void) | null = null;
  let now = 0;
  const i18n = createTestI18n();
  const view = mountGameRematch({
    doc, i18n,
    loadInfo: async () => INFO,
    seeks: {
      list: async () => { if (server.failList) throw new Error('offline'); return server.seeks; },
      create: async (body) => { log.created.push(body); const made = seek({}); server.seeks = [...server.seeks, made]; return made; },
      cancel: async (id) => { log.cancelled.push(id); server.seeks = server.seeks.filter((s) => s.id !== id); },
      accept: async (id) => { log.accepted.push(id); return incoming({ gameId: 'next' }); },
    },
    createVsBot: async (body) => { log.bots.push(body); return { id: 'bot-game' }; },
    openGame: (id) => { log.opened.push(id); },
    openLobby: () => { log.lobby += 1; },
    ownOffer: { get: () => saved.id, set: (id) => { saved.id = id; } },
    setInterval: (fn) => { tick = fn; return 1 as unknown as ReturnType<typeof setInterval>; },
    clearInterval: () => { tick = null; },
    now: () => now,
    ...over,
  });
  view.setGame(game);
  return {
    server, log, view, i18n, saved,
    el: (id: string) => elements.get(id)!,
    click: async (id: string) => { elements.get(id)!.click(); await settle(); },
    poll: async () => { tick?.(); await settle(); },
    polling: () => tick !== null,
    advance: (ms: number) => { now += ms; },
  };
}

test('rematch is offered only to a player of a finished game', () => {
  for (const game of [{ ...GAME, finished: false }, { ...GAME, myColor: null }, { ...GAME, players: null }]) {
    const t = setup({}, game);
    assert.equal(t.el('game-rematch').hidden, true);
    assert.equal(t.polling(), false, 'a live or watched game asks the server nothing');
  }
  assert.equal(setup().el('game-rematch').hidden, false);
});

test('an offer repeats the terms with colours swapped, then opens the matched game', async () => {
  const t = setup();
  await t.click('rematch-offer');
  assert.deepEqual(t.log.created, [{ opponent: 'bob', variant: 'standard', timeControl: TIME, rated: true, color: 'black' }]);
  assert.equal(t.el('rematch-offer').hidden, true);
  assert.equal(t.el('rematch-cancel').hidden, false);
  assert.match(t.el('rematch-status').textContent, /bob/);
  t.server.seeks = [seek({ gameId: 'next' })];
  await t.poll();
  assert.deepEqual(t.log.opened, ['next']);
  await t.poll();
  assert.deepEqual(t.log.opened, ['next'], 'the game is opened once');
});

test('a double click sends one offer', async () => {
  const t = setup();
  t.el('rematch-offer').click();
  await t.click('rematch-offer');
  assert.equal(t.log.created.length, 1);
});

test('cancelling withdraws the offer; a declined offer can be sent again', async () => {
  const t = setup();
  await t.click('rematch-offer');
  await t.click('rematch-cancel');
  assert.deepEqual(t.log.cancelled, ['b']);
  assert.equal(t.el('rematch-offer').hidden, false);
  await t.click('rematch-offer');
  t.server.seeks = [];
  await t.poll();
  assert.equal(t.el('rematch-status').textContent, t.i18n.t('game.rematch.declined'));
  assert.equal(t.el('rematch-offer').hidden, false);
});

test('an incoming rematch can be accepted or declined', async () => {
  const t = setup();
  t.server.seeks = [incoming()];
  await t.poll();
  assert.equal(t.el('rematch-accept').hidden, false);
  assert.equal(t.el('rematch-offer').hidden, true);
  assert.match(t.el('rematch-status').textContent, /bob/);
  await t.click('rematch-decline');
  assert.deepEqual(t.log.cancelled, ['a']);
  assert.equal(t.el('rematch-accept').hidden, true);
  t.server.seeks = [incoming()];
  await t.poll();
  await t.click('rematch-accept');
  assert.deepEqual(t.log.accepted, ['a']);
  assert.deepEqual(t.log.opened, ['next']);
});

test('another player’s seek, or different terms from this opponent, is not a rematch', async () => {
  const t = setup();
  t.server.seeks = [
    incoming({ creatorId: 'stranger' }),
    incoming({ timeControl: { ...TIME, initialMs: 60_000 } }),
    incoming({ rated: false }),
    incoming({ variant: 'atomic' }),
    incoming({ color: 'random' }),
    { ...incoming(), recipientHandle: undefined } as unknown as SeekView,
  ];
  await t.poll();
  assert.equal(t.el('rematch-accept').hidden, true);
});

test('offering when the opponent has already asked accepts theirs instead of crossing it', async () => {
  const t = setup();
  t.server.seeks = [incoming()];
  await t.click('rematch-offer');
  assert.deepEqual(t.log.created, []);
  assert.deepEqual(t.log.accepted, ['a']);
});

test('crossed offers settle on the older one, from both sides', async () => {
  const later = setup();
  await later.click('rematch-offer');
  later.server.seeks = [...later.server.seeks, incoming({ id: 'a' })];
  await later.poll();
  assert.deepEqual(later.log.cancelled, ['b']);
  assert.deepEqual(later.log.accepted, ['a']);

  const earlier = setup();
  await earlier.click('rematch-offer');
  earlier.server.seeks = [...earlier.server.seeks, incoming({ id: 'c' })];
  await earlier.poll();
  assert.deepEqual(earlier.log.accepted, [], 'the older offer waits to be accepted');
  assert.equal(earlier.el('rematch-cancel').hidden, false);
});

test('an unanswered offer is withdrawn when the window closes', async () => {
  const t = setup();
  await t.click('rematch-offer');
  t.advance(REMATCH_WINDOW_MS + 1);
  await t.poll();
  assert.deepEqual(t.log.cancelled, ['b']);
  assert.equal(t.el('rematch-status').textContent, t.i18n.t('game.rematch.expired'));
  assert.equal(t.el('rematch-offer').hidden, false);
});

test('a failed offer says so and a failed poll keeps the offer', async () => {
  const failing = setup({ loadInfo: async () => { throw new Error('offline'); } });
  await failing.click('rematch-offer');
  assert.equal(failing.el('rematch-error').hidden, false);
  assert.equal(failing.el('rematch-offer').hidden, false);

  const t = setup();
  await t.click('rematch-offer');
  t.server.failList = true;
  await t.poll();
  assert.equal(t.el('rematch-cancel').hidden, false, 'a network blip is not a refusal');
});

test('the computer starts at once at the same level with colours swapped', async () => {
  const t = setup({}, { ...GAME, myColor: 'b', players: { white: ENGINE_BOT_USER_IDS.master, black: 'me' } });
  assert.equal(t.polling(), false, 'a computer never sends an offer');
  await t.click('rematch-offer');
  assert.deepEqual(t.log.bots, [{ level: 'master', variant: 'standard', timeControl: TIME, color: 'white' }]);
  assert.deepEqual(t.log.opened, ['bot-game']);
  assert.deepEqual(t.log.created, []);
});

test('leaving the game withdraws an open offer and ignores late answers', async () => {
  const t = setup();
  await t.click('rematch-offer');
  t.view.dispose();
  await settle();
  assert.deepEqual(t.log.cancelled, ['b']);
  assert.equal(t.polling(), false);
  t.el('rematch-offer').click();
  await settle();
  assert.equal(t.log.created.length, 1);
});

test('an offer that lands after leaving is withdrawn', async () => {
  let land: (value: SeekView) => void = () => {};
  const cancelled: string[] = [];
  const t = setup({
    seeks: {
      list: async () => [], accept: async () => seek({}),
      create: () => new Promise((resolve) => { land = resolve; }),
      cancel: async (id) => { cancelled.push(id); },
    },
  });
  await t.click('rematch-offer');
  t.view.dispose();
  land(seek({}));
  await settle();
  assert.deepEqual(cancelled, ['b']);
});

test('language changes re-translate the standing offer', async () => {
  const t = setup();
  await t.click('rematch-offer');
  t.i18n.setLocale('ar');
  t.view.relocalize();
  assert.equal(t.el('rematch-status').textContent, t.i18n.t('game.rematch.waiting', { handle: 'bob' }));
});

test('an offer accepted as its window closes still opens the game', async () => {
  let list: SeekView[] = [];
  const t = setup({
    seeks: {
      list: async () => list, accept: async () => seek({}),
      create: async () => { list = [seek({})]; return seek({}); },
      cancel: async () => { list = [seek({ gameId: 'next' })]; throw new Error('404: already accepted'); },
    },
  });
  await t.click('rematch-offer');
  t.advance(REMATCH_WINDOW_MS + 1);
  await t.poll();
  assert.equal(t.el('rematch-cancel').hidden, false, 'not reported as withdrawn');
  await t.poll();
  assert.deepEqual(t.log.opened, ['next']);
});

for (const [name, leave] of [
  ['cancelling', (t: ReturnType<typeof setup>) => t.el('rematch-cancel').click()],
  ['signing out', (t: ReturnType<typeof setup>) => t.view.setGame({ ...GAME, myColor: null })],
] as const) {
  test(`${name} while crossed offers settle never leaves a hidden second action running`, async () => {
    let confirmCancel: () => void = () => {};
    const accepted: string[] = [];
    let list: SeekView[] = [];
    const t = setup({
      seeks: {
        list: async () => list,
        create: async () => { list = [seek({}), incoming({ id: 'a' })]; return seek({}); },
        cancel: () => new Promise((resolve) => { confirmCancel = resolve; }),
        accept: async (id) => { accepted.push(id); return incoming({ gameId: 'next' }); },
      },
    });
    await t.click('rematch-offer');
    await t.poll();
    assert.equal(t.el('rematch-cancel').getAttribute('aria-disabled'), 'true', 'the settle is visibly in progress');
    leave(t);
    confirmCancel();
    await settle();
    assert.deepEqual(accepted, name === 'signing out' ? [] : ['a']);
  });
}

test('an idle screen stops asking after the window, and offering then takes the opponent’s offer', async () => {
  const t = setup();
  t.advance(REMATCH_WINDOW_MS + 1);
  await t.poll();
  assert.equal(t.polling(), false);
  t.server.seeks = [incoming()];
  await t.click('rematch-offer');
  assert.deepEqual([t.log.created, t.log.accepted], [[], ['a']]);
});

test('an offer already on screen is watched past the window until it is gone', async () => {
  const t = setup();
  t.server.seeks = [incoming()];
  await t.poll();
  t.advance(REMATCH_WINDOW_MS + 1);
  await t.poll();
  assert.equal(t.el('rematch-accept').hidden, false);
  t.server.seeks = [];
  await t.poll();
  await t.poll();
  assert.equal(t.polling(), false);
});

test('an accept whose answer was lost is asked again and opens the game', async () => {
  let online = false;
  const asked: string[] = [];
  const t = setup({ seeks: {
    list: async () => (online ? [] : [incoming()]), create: async () => seek({}), cancel: async () => {},
    accept: async (id) => { asked.push(id); if (!online) throw new NetworkError('offline'); return incoming({ gameId: 'next' }); },
  } });
  await t.poll();
  await t.click('rematch-accept');
  assert.equal(t.el('rematch-error').hidden, false);
  await t.poll();
  assert.deepEqual(t.log.opened, []);
  online = true;
  await t.poll();
  assert.deepEqual(t.log.opened, ['next']);
  assert.deepEqual(asked, ['a', 'a', 'a']);
});

test('an accept the server refused is not asked again', async () => {
  let asked = 0;
  const t = setup({ seeks: {
    list: async () => [incoming()], create: async () => seek({}), cancel: async () => {},
    accept: async () => { asked += 1; throw new Error('404'); },
  } });
  await t.poll();
  await t.click('rematch-accept');
  await t.poll();
  assert.equal(asked, 1);
});

test('polling does not re-announce an unchanged status', async () => {
  const t = setup();
  await t.click('rematch-offer');
  const status = t.el('rematch-status');
  let writes = 0;
  let text = status.textContent;
  Object.defineProperty(status, 'textContent', { get: () => text, set: (value: string) => { writes += 1; text = value; } });
  await t.poll();
  await t.poll();
  assert.equal(writes, 0);
});

test('after a reload the offer sent from this screen is found again, even once accepted', async () => {
  for (const matched of [false, true]) {
    const t = setup();
    t.saved.id = 'b';
    t.server.seeks = [seek({ gameId: matched ? 'next' : null })];
    await t.poll();
    assert.equal(t.el('rematch-offer').hidden, true, 'the offer still stands');
    assert.deepEqual(t.log.opened, matched ? ['next'] : []);
  }
});

test('a challenge sent from elsewhere is never taken over or withdrawn, whatever its terms', async () => {
  for (const other of [seek({ id: 'lobby' }), seek({ id: 'lobby', gameId: 'old' })]) {
    const t = setup();
    t.server.seeks = [other];
    await t.poll();
    assert.equal(t.el('rematch-cancel').hidden, true);
    t.view.dispose();
    await settle();
    assert.deepEqual([t.log.cancelled, t.log.opened], [[], []]);
  }
});

test('the offer is remembered only while it stands', async () => {
  const t = setup();
  await t.click('rematch-offer');
  assert.equal(t.saved.id, 'b');
  await t.click('rematch-cancel');
  assert.equal(t.saved.id, null);
});

/** An open seek anyone may take, on the terms just played. */
const publicSeek = (over: Partial<SeekView> = {}): SeekView => {
  const { recipientHandle: _private, ...rest } = seek({ id: 'p', creatorId: 'stranger', creatorHandle: 'carol', color: 'random', ...over });
  return rest;
};

test('a new opponent is the first other player already waiting on the same terms', async () => {
  const t = setup();
  t.server.seeks = [
    seek({ id: 'x1', creatorId: 'stranger' }), publicSeek({ id: 'x2', creatorId: 'them' }), publicSeek({ id: 'x3', rated: false }),
    publicSeek({ id: 'x4', variant: 'atomic' }), publicSeek({ id: 'x5', timeControl: { ...TIME, initialMs: 60_000 } }), publicSeek(),
  ];
  await t.click('new-opponent');
  assert.deepEqual([t.log.accepted, t.log.opened, t.log.created], [['p'], ['next'], []]);
});

test('with nobody waiting, a public seek is posted once and the lobby does the waiting', async () => {
  const t = setup();
  t.el('new-opponent').click();
  await t.click('new-opponent');
  assert.deepEqual(t.log.created, [{ variant: 'standard', timeControl: TIME, rated: true, color: 'random' }]);
  assert.equal(t.log.lobby, 1);
  assert.equal(t.polling(), false);
  t.view.dispose();
  await settle();
  assert.deepEqual(t.log.cancelled, [], 'going to the lobby keeps the seek');

  const again = setup();
  again.server.seeks = [publicSeek({ creatorId: 'me' })];
  await again.click('new-opponent');
  assert.deepEqual([again.log.created, again.log.lobby], [[], 1], 'a seek already standing is not doubled');
});

test('a waiting player who was just taken is replaced by an own seek, but a lost answer is not', async () => {
  for (const [error, created] of [[new HttpError({ message: 'gone', status: 404, retryable: false, code: 'not_found' }), 1], [new NetworkError('offline'), 0]] as const) {
    let made = 0;
    const t = setup({ seeks: {
      list: async () => [publicSeek()], create: async () => { made += 1; return publicSeek(); }, cancel: async () => {},
      accept: async () => { throw error; },
    } });
    await t.click('new-opponent');
    assert.deepEqual([made, t.log.lobby], [created, created]);
    assert.equal(t.el('rematch-error').hidden, created === 1);
  }
});

test('looking elsewhere declines the opponent who is waiting for an answer', async () => {
  const t = setup();
  t.server.seeks = [incoming()];
  await t.poll();
  await t.click('new-opponent');
  assert.deepEqual(t.log.cancelled, ['a']);
  assert.equal(t.log.lobby, 1);
});

test('new opponent is not offered against the computer or while an offer stands', async () => {
  assert.equal(setup({}, { ...GAME, players: { white: 'me', black: ENGINE_BOT_USER_IDS.master } }).el('new-opponent').hidden, true);
  const t = setup();
  assert.equal(t.el('new-opponent').hidden, false);
  await t.click('rematch-offer');
  assert.equal(t.el('new-opponent').hidden, true);
});

test('leaving while a public seek is being posted withdraws it', async () => {
  let land: (value: SeekView) => void = () => {};
  const cancelled: string[] = [];
  const t = setup({ seeks: {
    list: async () => [], accept: async () => seek({}), cancel: async (id) => { cancelled.push(id); },
    create: () => new Promise((resolve) => { land = resolve; }),
  } });
  await t.click('new-opponent');
  t.view.dispose();
  land(publicSeek());
  await settle();
  assert.deepEqual([cancelled, t.log.lobby], [['p'], 0]);
});

test('an accept left unanswered is settled before a new opponent is looked for', async () => {
  let online = false;
  const accepted: string[] = [];
  const created: CreateSeekRequest[] = [];
  const t = setup({ seeks: {
    list: async () => (online ? [] : [publicSeek()]), cancel: async () => {},
    create: async (body) => { created.push(body); return publicSeek(); },
    accept: async (id) => { accepted.push(id); if (!online) throw new NetworkError('offline'); return publicSeek({ gameId: 'next' }); },
  } });
  t.advance(REMATCH_WINDOW_MS + 1);
  await t.poll();
  await t.click('new-opponent');
  assert.equal(t.polling(), true, 'the lost answer is asked for again');
  online = true;
  await t.click('new-opponent');
  assert.deepEqual([accepted, created, t.log.opened], [['p', 'p'], [], ['next']]);
});

test('an offer standing from before a reload is withdrawn, or its game opened, before looking elsewhere', async () => {
  const t = setup();
  t.saved.id = 'b';
  t.server.seeks = [seek({})];
  await t.click('new-opponent');
  assert.deepEqual([t.log.cancelled, t.saved.id, t.log.lobby], [['b'], null, 1]);

  const taken = setup();
  taken.saved.id = 'b';
  taken.server.seeks = [seek({ gameId: 'next' })];
  await taken.click('new-opponent');
  assert.deepEqual([taken.log.opened, taken.log.created], [['next'], []]);

  const refused = setup({ seeks: {
    list: async () => [seek({})], create: async () => seek({}), accept: async () => seek({}),
    cancel: async () => { throw new Error('404: already accepted'); },
  } });
  refused.saved.id = 'b';
  await refused.click('new-opponent');
  assert.deepEqual([refused.saved.id, refused.log.lobby, refused.el('rematch-error').hidden], ['b', 0, false]);
});

test('an offer that arrived since the last poll is declined too', async () => {
  const t = setup();
  t.server.seeks = [incoming()];
  await t.click('new-opponent');
  assert.deepEqual(t.log.cancelled, ['a']);
});

for (const button of ['new-opponent', 'rematch-offer']) {
  test(`${button} pressed while a lost accept is being asked again waits for that answer`, async () => {
    let answer: (value: SeekView) => void = () => {};
    const accepted: string[] = [];
    const created: CreateSeekRequest[] = [];
    const t = setup({ seeks: {
      list: async () => (accepted.length ? [] : [incoming()]), cancel: async () => {},
      create: async (body) => { created.push(body); return seek({}); },
      accept: (id) => {
        accepted.push(id);
        return accepted.length === 1 ? Promise.reject(new NetworkError('offline')) : new Promise((resolve) => { answer = resolve; });
      },
    } });
    await t.poll();
    await t.click('rematch-accept');
    await t.poll();
    await t.click(button);
    answer(incoming({ gameId: 'next' }));
    await settle();
    assert.deepEqual([accepted, created, t.log.opened, t.log.lobby], [['a', 'a'], [], ['next'], 0]);
  });
}

test('leaving while a standing offer is withdrawn touches nothing afterwards', async () => {
  let confirmCancel: () => void = () => {};
  const cancelled: string[] = [];
  const t = setup({ seeks: {
    list: async () => [seek({}), incoming()], create: async () => seek({}), accept: async () => seek({}),
    cancel: (id) => { cancelled.push(id); return new Promise((resolve) => { confirmCancel = resolve; }); },
  } });
  t.saved.id = 'b';
  await t.click('new-opponent');
  t.view.dispose();
  t.saved.id = 'later';
  confirmCancel();
  await settle();
  assert.deepEqual([cancelled, t.saved.id], [['b'], 'later']);
});
