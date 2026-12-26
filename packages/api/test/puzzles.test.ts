import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryPuzzleRatingsRepository } from '@chess-platform/persistence';
import { filePuzzleLibrary, PuzzleTrainer, type LibraryPuzzle } from '../src/puzzles.js';
import { startHarness } from './helpers.js';

const FEN = '6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1';
const row = (id: string, rating: number, themes = 'endgame'): LibraryPuzzle => [id, FEN, ['a1a8'], rating, themes];
const trainer = (rows: readonly LibraryPuzzle[]) =>
  new PuzzleTrainer(new InMemoryPuzzleRatingsRepository(), async () => rows, () => 1_000, () => 0);

test('a puzzle comes from near the player, stays until answered, and is not given twice', async () => {
  const puzzles = trainer([row('low', 700), row('near', 1230), row('close', 1300), row('high', 2600)]);
  const first = await puzzles.next('me', undefined, 'normal');
  assert.equal(first.puzzle.id, 'near');
  assert.deepEqual(first.puzzle.themes, ['endgame']);
  assert.deepEqual([first.player.rating, first.player.provisional, first.player.played], [1200, true, 0]);
  assert.equal((await puzzles.next('me', undefined, 'normal')).puzzle.id, 'near');

  const won = await puzzles.answer('me', 'near', true);
  assert.ok(won.change > 100, 'a first answer says a lot');
  assert.equal(won.player.rating, 1200 + won.change);
  assert.deepEqual([won.player.played, won.player.solved, won.player.streak, won.player.bestStreak], [1, 1, 1, 1]);
  await assert.rejects(puzzles.answer('me', 'near', true), /not waiting/);

  assert.equal((await puzzles.next('me', undefined, 'normal')).puzzle.id, 'close');
  const lost = await puzzles.answer('me', 'close', false);
  assert.ok(lost.change < 0);
  assert.deepEqual([lost.player.streak, lost.player.bestStreak, lost.player.solved], [0, 1, 1]);
  assert.deepEqual(lost.player.recent.map((attempt) => [attempt.id, attempt.solved]), [['close', false], ['near', true]]);
});

test('once every puzzle is met, one is given again', async () => {
  const puzzles = trainer([row('only', 1200)]);
  for (let round = 1; round <= 3; round++) {
    assert.equal((await puzzles.next('me', undefined, 'normal')).puzzle.id, 'only');
    assert.equal((await puzzles.answer('me', 'only', true)).player.played, round);
  }
});

test('two pages that ask at once get the same puzzle, and the answer to it counts', async () => {
  let pick = 0;
  const puzzles = new PuzzleTrainer(new InMemoryPuzzleRatingsRepository(),
    async () => [row('one', 1200), row('two', 1210), row('three', 1220)], () => 1_000, () => (pick++ % 3) / 3);
  const given = await Promise.all([1, 2, 3].map(() => puzzles.next('me', undefined, 'normal')));
  assert.equal(new Set(given.map(({ puzzle }) => puzzle.id)).size, 1);
  assert.equal((await puzzles.answer('me', given[2]!.puzzle.id, true)).player.played, 1);
});

test('no puzzle is repeated while another near the level was never met', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => row(`p${i}`, 400));
  const puzzles = trainer(rows);
  const met = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const { puzzle } = await puzzles.next('me', undefined, 'normal');
    met.add(puzzle.id);
    await puzzles.answer('me', puzzle.id, false);
  }
  assert.equal(met.size, rows.length);
});

test('a puzzle from far off stays until it is answered or another difficulty is asked for', async () => {
  const puzzles = trainer([row('far', 1900, 'fork'), row('further', 2100, 'fork'), row('easy', 950)]);
  assert.equal((await puzzles.next('me', 'fork', 'normal')).puzzle.id, 'far');
  assert.equal((await puzzles.next('me', 'fork', 'normal')).puzzle.id, 'far');
  assert.equal((await puzzles.next('me', undefined, 'normal')).puzzle.id, 'far');
  assert.equal((await puzzles.next('me', undefined, 'easier')).puzzle.id, 'easy');
});

test('difficulty and theme choose the puzzle', async () => {
  const puzzles = trainer([row('easy', 950), row('even', 1200), row('hard', 1450), row('fork', 1900, 'fork middlegame')]);
  const id = async (theme: string | undefined, level: 'easier' | 'normal' | 'harder') => (await puzzles.next('me', theme, level)).puzzle.id;
  assert.equal(await id(undefined, 'easier'), 'easy');
  assert.equal(await id(undefined, 'harder'), 'hard');
  assert.equal(await id(undefined, 'normal'), 'even');
  assert.equal(await id('fork', 'normal'), 'fork', 'a rare theme reaches further');
  await assert.rejects(id('nonsense', 'normal'), /theme/);
});

test('a rating settles but never freezes, and stays within bounds', async () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(`p${i}`, 400));
  const puzzles = trainer(rows);
  let last = 0;
  for (let i = 0; i < 80; i++) {
    const { puzzle } = await puzzles.next('me', undefined, 'normal');
    last = (await puzzles.answer('me', puzzle.id, false)).player.rating;
    assert.ok(last >= 400);
  }
  const { puzzle } = await puzzles.next('me', undefined, 'normal');
  const back = await puzzles.answer('me', puzzle.id, true);
  assert.equal(back.player.provisional, false);
  assert.ok(back.change >= 5, `still moves: ${back.change}`);
});

test('themes show where a player is strong and weak, what they missed, and how the rating moved', async () => {
  const DAY = 86_400_000;
  let now = 0;
  const rows = [row('a', 1000, 'fork short'), row('b', 1400, 'fork'), row('c', 1200, 'pin'), row('d', 1200, 'pin')];
  const puzzles = new PuzzleTrainer(new InMemoryPuzzleRatingsRepository(), async () => rows, () => now, () => 0);
  assert.deepEqual(await puzzles.themes('me', undefined), { played: 0, solved: 0, performance: null, themes: [], history: [], missed: [] });
  const last: Record<string, number> = {};
  for (const [day, theme, solved] of [[1, 'fork', true], [1, 'fork', true], [40, 'pin', false], [41, 'pin', false]] as const) {
    now = day * DAY + 1;
    const { puzzle } = await puzzles.next('me', theme, 'normal');
    last[day] = (await puzzles.answer('me', puzzle.id, solved)).player.rating;
  }
  const ever = await puzzles.themes('me', undefined);
  assert.deepEqual([ever.played, ever.solved, ever.performance], [4, 2, 1200]);
  assert.deepEqual(ever.themes.find(({ theme }) => theme === 'fork'), { theme: 'fork', played: 2, solved: 2, performance: 1450 });
  assert.deepEqual(ever.themes.find(({ theme }) => theme === 'pin'), { theme: 'pin', played: 2, solved: 0, performance: 950 });
  assert.deepEqual(ever.history.map(({ at, rating }) => [Math.floor(Date.parse(at) / DAY), rating]), [[1, last[1]], [40, last[40]], [41, last[41]]]);
  assert.deepEqual([...ever.missed].sort(), ['c', 'd']);
  const week = await puzzles.themes('me', 7);
  assert.deepEqual([week.played, week.themes.map(({ theme }) => theme)], [2, ['pin']]);
});

test('the shipped library can be read', async () => {
  const rows = await filePuzzleLibrary('../web/public/training-v1.json')();
  assert.equal(rows.length, 20_000);
  const { puzzle } = await trainer(rows).next('me', 'mateIn2', 'normal');
  assert.ok(puzzle.themes.includes('mateIn2') && Math.abs(puzzle.rating - 1200) <= 75);
});

test('the routes rate a guest or a player and refuse everybody else', async () => {
  const h = await startHarness({}, { puzzleLibrary: async () => [row('one', 1200)] });
  try {
    const guest = await h.json('POST', '/v1/auth/guest');
    for (const token of [(await h.makeUser('solver')).token, guest.body.tokens.accessToken]) {
      const ask = (path: string, body: object) => h.json('POST', `/v1/me/puzzles/${path}`, { token, body });
      assert.equal((await h.json('GET', '/v1/me/puzzles', { token })).body.rating, 1200);
      assert.equal((await ask('one/answer', { solved: true })).status, 409, 'not handed out yet');
      const task = await ask('next', { theme: 'endgame', difficulty: 'harder' });
      assert.deepEqual(task.body.puzzle, { id: 'one', fen: FEN, line: ['a1a8'], rating: 1200, themes: ['endgame'] });
      const done = await ask('one/answer', { solved: true });
      assert.equal(done.status, 200);
      assert.equal((await h.json('GET', '/v1/me/puzzles', { token })).body.rating, 1200 + done.body.change);
      assert.equal((await ask('one/answer', { solved: true })).status, 409);
      assert.equal((await ask('one/answer', { solved: 'yes' })).status, 422);
      const { body: known } = await h.json('GET', '/v1/me/puzzles/themes?days=30', { token });
      assert.deepEqual([known.played, known.themes[0].theme], [1, 'endgame']);
      for (const days of ['0', 'week', '']) assert.equal((await h.json('GET', `/v1/me/puzzles/themes?days=${days}`, { token })).status, 422);
      for (const body of [{ difficulty: 'silly' }, { theme: 'silly' }, { rating: 3000 }]) assert.equal((await ask('next', body)).status, 422);
    }
    for (const path of ['', '/themes']) assert.equal((await h.json('GET', `/v1/me/puzzles${path}`)).status, 401);
    assert.equal((await h.json('POST', '/v1/me/puzzles/next', { body: {} })).status, 401);
  } finally {
    await h.close();
  }
  const bare = await startHarness();
  try {
    const { token } = await bare.makeUser('solver');
    assert.equal((await bare.json('POST', '/v1/me/puzzles/next', { token, body: {} })).status, 503);
  } finally {
    await bare.close();
  }
});
