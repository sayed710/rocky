import { test } from 'node:test';
import assert from 'node:assert/strict';

import { GambitClient } from '../src/api/client.js';
import { createTeam, mountCreateButton, openCreateTournament, openReport, teamSlug, tournamentFrom } from '../src/app/page-actions.js';
import { mountSeasons } from '../src/app/seasons.js';
import { createI18nManager } from '../src/i18n/index.js';
import type { HttpRequest, HttpResponse } from '../src/ports/http.js';
import { FakeTransport, json } from './support/fake-transport.js';
import { FakeElement, createFakeDoc } from './support/localization-dom.js';

const ME = '01a2ad89-6401-7000-acfc-8cad39a80008';
const settle = async (): Promise<void> => { for (let i = 0; i < 12; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

function page(ids: readonly string[], answer: (request: HttpRequest, path: string) => HttpResponse) {
  const elements = new Map(ids.map((id) => [id, new FakeElement('div', id)]));
  const doc = createFakeDoc(elements);
  const went: string[] = [];
  const asked: string[] = [];
  const view = { location: { assign: (to: string) => went.push(to), reload: () => went.push('reload') }, confirm: (text: string) => { asked.push(text); return true; } };
  Object.defineProperty(doc, 'defaultView', { value: view, configurable: true });
  const body = new FakeElement('body');
  Object.defineProperty(doc, 'body', { value: body, configurable: true });
  const transport = new FakeTransport().onEach((request) => answer(request, new URL(request.url).pathname));
  const api = new GambitClient({ baseUrl: 'http://localhost', transport });
  api.session.adopt({
    user: { id: ME, handle: 'me', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
    tokens: { accessToken: 'a', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2099-01-01T00:00:00Z' },
  });
  return { doc, elements, body, went, asked, api, transport, i18n: createI18nManager({ initialLocale: 'en' }) };
}
const sent = (request: HttpRequest | undefined): unknown => JSON.parse(String(request?.body ?? '{}'));

test('a team address comes from its name, and a name without Latin letters gets a code', () => {
  assert.equal(teamSlug('  Café & Knights!! '), 'cafe-knights');
  assert.equal(teamSlug('فرسان القاهرة', () => 'abc123'), 'team-abc123');
  assert.match(teamSlug(`${'x'.repeat(49)} y`), /^x{49}$/);
});

test('a taken team address gets a code after it, and any other refusal is passed on', async () => {
  let calls = 0;
  const p = page([], () => (++calls === 1 ? json(409, { error: { code: 'conflict', message: 'taken' } }) : json(201, { slug: 'knights-abc123' })));
  const team = await createTeam(p.api, { name: 'Knights', visibility: 'public' }, () => 'abc123');
  assert.equal(team.slug, 'knights-abc123');
  assert.deepEqual(p.transport.calls.map((call) => (sent(call) as { slug: string }).slug), ['knights', 'knights-abc123']);

  const refused = page([], () => json(422, { error: { code: 'validation', message: 'no' } }));
  await assert.rejects(createTeam(refused.api, { name: 'Knights', visibility: 'public' }));
  assert.equal(refused.transport.calls.length, 1);
});

test('a tournament is described by the answers that were asked for', () => {
  assert.deepEqual(tournamentFrom({ name: 'A', format: 'arena', minutes: '3', increment: '2', duration: '45', variant: 'atomic' }), {
    name: 'A', format: 'arena', variant: 'atomic', durationMs: 2_700_000,
    timeControl: { kind: 'increment', initialMs: 180_000, incrementMs: 2000, delayMs: 0 },
  });
  assert.deepEqual(tournamentFrom({ name: 'B', format: 'swiss', pace: 'daily', rounds: '4' }), {
    name: 'B', format: 'swiss', variant: 'standard', rounds: 4,
    timeControl: { kind: 'daily', initialMs: 86_400_000, incrementMs: 0, delayMs: 0 },
  });
});

test('the tournament form asks only what the chosen format needs', () => {
  const p = page([], () => json(500, {}));
  openCreateTournament(p.doc, p.api, p.i18n);
  const field = (name: string): FakeElement => p.body.querySelector(`[name="${name}"]`)!;
  const asked = (): string[] => ['pace', 'minutes', 'increment', 'duration', 'rounds', 'variant'].filter((name) => !field(name).disabled);
  assert.deepEqual(asked(), ['minutes', 'increment', 'duration', 'variant']);
  field('format').value = 'swiss';
  p.body.querySelector('form')!.dispatchEvent({ type: 'change' });
  assert.deepEqual(asked(), ['pace', 'minutes', 'increment', 'rounds', 'variant']);
  field('pace').value = 'daily';
  p.body.querySelector('form')!.dispatchEvent({ type: 'change' });
  assert.deepEqual(asked(), ['pace', 'rounds']);
});

test('a report carries the game out of a pasted link, and says when the limit is reached', async () => {
  let status = 429;
  const p = page([], () => json(status, status === 201 ? { id: 'r' } : { error: { code: 'rate_limited', message: 'slow down' } }));
  openReport(p.doc, p.api, p.i18n, { id: 'them', handle: 'Rook' });
  const form = p.body.querySelector('form')!;
  p.body.querySelector('[name="game"]')!.value = `http://localhost/game/${ME}?x=1`;
  form.dispatchEvent({ type: 'submit' });
  await settle();
  assert.match(form.textContent, /many times/);
  status = 201;
  form.dispatchEvent({ type: 'submit' });
  await settle();
  assert.deepEqual(sent(p.transport.calls.at(-1)), { subjectId: 'them', reason: 'cheating', gameId: ME });
  assert.equal(p.body.querySelector('form')!.textContent, 'Report sent. The moderators will look into it.');
});

test('the create button is there only for someone signed in', () => {
  const p = page(['teams-create'], () => json(500, {}));
  const button = mountCreateButton(p.doc, p.api, p.i18n, 'teams');
  const host = p.elements.get('teams-create')!;
  assert.equal(host.children.length, 0);
  button.session(ME);
  assert.equal(host.textContent, 'Create team');
  button.session(null);
  assert.equal(host.children.length, 0);
  button.dispose();
});

type Detail = Record<string, unknown>;
async function entry(detail: Detail, options: { user?: string | null; roles?: string[]; board?: boolean } = {}) {
  const games = options.board ? [{ kind: 'game', gameId: 'g1', white: ME, black: 'x' }] : [];
  const p = page(['daily-entry', 'entry-status'], (request, path) => {
    if (path === '/v1/users/me') return json(200, { id: ME, roles: options.roles ?? [] });
    if (path.endsWith('/live')) return json(200, { games, standings: [] });
    if (path.endsWith('/rounds')) return json(200, [{ roundIndex: 0, pairings: games }]);
    if (request.method === 'GET') return json(200, { id: 't1', timeControl: { kind: 'sudden_death' }, participants: [], ...detail });
    return json(200, { id: 't1' });
  });
  const seasons = mountSeasons(p.doc, p.api, p.i18n, 't1');
  await seasons.session(options.user === undefined ? ME : options.user);
  const host = p.elements.get('daily-entry')!;
  seasons.dispose();
  return { ...p, host, ids: host.children.map((child) => child.id).filter(Boolean) };
}

test('anyone signed in can join a tournament that is open, whatever its time control', async () => {
  for (const format of ['swiss', 'round_robin', 'arena']) {
    assert.deepEqual((await entry({ format, state: 'registration' })).ids, ['daily-join'], format);
  }
  assert.deepEqual((await entry({ format: 'arena', state: 'running' })).ids, ['daily-join']);
  const closed = await entry({ format: 'swiss', state: 'running', participants: ['x'] });
  assert.deepEqual(closed.ids, []);
  assert.match(closed.host.textContent, /nobody new can join/);
  assert.deepEqual((await entry({ format: 'arena', state: 'finished', participants: [ME] })).ids, []);
});

test('a player of a running tournament gets their board and a way out', async () => {
  for (const format of ['swiss', 'arena']) {
    const p = await entry({ format, state: 'running', participants: [ME, 'x'] }, { board: true });
    assert.deepEqual(p.ids, ['daily-board', 'daily-leave'], format);
  }
});

test('whoever left an arena can come back, and whoever left another format is told so', async () => {
  const arena = await entry({ format: 'arena', state: 'running', participants: [ME, 'x'], withdrawn: [ME] });
  assert.deepEqual(arena.ids, ['daily-join']);
  assert.match(arena.host.textContent, /Come back/);
  const swiss = await entry({ format: 'swiss', state: 'running', participants: [ME, 'x'], withdrawn: [ME] });
  assert.deepEqual(swiss.ids, []);
  assert.match(swiss.host.textContent, /You withdrew/);
});

test('a visitor is told to sign in, and a director can start once two have joined', async () => {
  const visitor = await entry({ format: 'swiss', state: 'registration' }, { user: null });
  assert.match(visitor.host.textContent, /Sign in to join/);
  const director = await entry({ format: 'swiss', state: 'registration', participants: ['x'] }, { roles: ['tournament_director'] });
  assert.deepEqual(director.ids, ['daily-join', 'daily-start', 'daily-refresh']);
  assert.equal(director.host.querySelector('#daily-start')!.disabled, true);
});

test('leaving a running Swiss is confirmed first, and a refusal is explained', async () => {
  let refuse = true;
  const swiss = { id: 't1', format: 'swiss', state: 'running', timeControl: { kind: 'sudden_death' }, participants: [ME, 'x'], roundsGenerated: 1 };
  const p = page(['daily-entry', 'entry-status'], (request, path) => {
    if (path === '/v1/users/me') return json(200, { id: ME, roles: [] });
    if (path.endsWith('/rounds')) return json(200, []);
    if (request.method === 'DELETE') return refuse ? json(409, { error: { code: 'conflict', message: 'busy' } }) : json(200, { ...swiss, withdrawn: [ME] });
    return json(200, swiss);
  });
  const seasons = mountSeasons(p.doc, p.api, p.i18n, 't1');
  await seasons.session(ME);
  const leave = p.elements.get('daily-entry')!.querySelector('#daily-leave')!;
  leave.click();
  await settle();
  assert.equal(p.asked.length, 1);
  assert.match(p.elements.get('entry-status')!.textContent, /Something changed/);
  assert.deepEqual(p.went, []);
  refuse = false;
  leave.disabled = false;
  leave.click();
  await settle();
  assert.deepEqual(p.went, ['reload']);
  seasons.dispose();
});

test('joining an arena that is running leads straight to the board it gives', async () => {
  const arena = { id: 't1', format: 'arena', state: 'running', timeControl: { kind: 'sudden_death' }, participants: ['x'] };
  const p = page(['daily-entry', 'entry-status'], (request, path) => {
    if (path === '/v1/users/me') return json(200, { id: ME, roles: [] });
    if (path.endsWith('/live')) return json(200, { standings: [], games: [{ gameId: 'g7', white: 'x', black: ME }] });
    return json(200, request.method === 'POST' ? { ...arena, participants: ['x', ME] } : arena);
  });
  const seasons = mountSeasons(p.doc, p.api, p.i18n, 't1');
  await seasons.session(ME);
  p.elements.get('daily-entry')!.querySelector('#daily-join')!.click();
  await settle();
  assert.deepEqual(p.went, ['/game/g7?tournament=t1']);
  seasons.dispose();
});

test('a round game that is over is not offered as the board to go to, even when asking about it fails once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let status = 200;
  const swiss = { id: 't1', format: 'swiss', state: 'running', timeControl: { kind: 'sudden_death' }, participants: [ME, 'x'], roundsGenerated: 1 };
  const p = page(['daily-entry', 'entry-status'], (_request, path) => {
    if (path === '/v1/users/me') return json(200, { id: ME, roles: [] });
    if (path.endsWith('/rounds')) return json(200, [{ roundIndex: 0, pairings: [{ kind: 'game', gameId: 'g1', white: ME, black: 'x' }] }]);
    if (path === '/v1/games/g1') return json(status, { id: 'g1', result: '1-0', endedAt: '2026-01-01T00:10:00Z' });
    return json(200, swiss);
  });
  const seasons = mountSeasons(p.doc, p.api, p.i18n, 't1');
  await seasons.session(ME);
  const host = p.elements.get('daily-entry')!;
  assert.equal(host.querySelector('#daily-board'), null);
  assert.match(host.textContent, /opens by itself/);
  status = 403;
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(p.went, []);
  seasons.dispose();
});

test('leaving or coming back to a running arena in another tab changes the buttons here', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let withdrawn: string[] = [];
  const p = page(['daily-entry', 'entry-status'], (_request, path) => {
    if (path === '/v1/users/me') return json(200, { id: ME, roles: [] });
    if (path.endsWith('/live')) return json(200, { games: [], standings: [] });
    return json(200, { id: 't1', format: 'arena', state: 'running', timeControl: { kind: 'sudden_death' }, participants: [ME, 'x'], withdrawn });
  });
  const seasons = mountSeasons(p.doc, p.api, p.i18n, 't1');
  await seasons.session(ME);
  const buttons = (): string[] => p.elements.get('daily-entry')!.children.map((child) => child.id).filter(Boolean);
  assert.deepEqual(buttons(), ['daily-leave']);
  for (const [now, expected] of [[[ME], 'daily-join'], [[], 'daily-leave']] as const) {
    withdrawn = [...now];
    t.mock.timers.tick(5000);
    await settle();
    assert.deepEqual(buttons(), [expected]);
  }
  assert.deepEqual(p.went, []);
  seasons.dispose();
});
