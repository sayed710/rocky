import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Position } from '@chess-platform/core';
import { bankRecord, parseBank, readBank, rememberPuzzle } from '../src/app/puzzle-bank.js';
import { isTheme, motifs, puzzlesOf, themeName, type Puzzle } from '../src/app/puzzle-library.js';
import { puzzleNote } from '../src/app/puzzle-notes.js';
import { levelOf, newSeed, placeOf, readStreaks, RUN_LENGTH, runOf, runPath, saveStreaks, sentRun } from '../src/app/puzzle-streak.js';
import { parseRoute, routeToPath } from '../src/app/router.js';

const ROWS = JSON.parse(readFileSync('public/training-v1.json', 'utf8')) as Puzzle[];
function fakeWindow(kept: Record<string, string> = {}): Window {
  const store = new Map(Object.entries(kept));
  return { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } } as unknown as Window;
}

test('a run climbs from easy to hard, never repeats, and is the same for the same seed', () => {
  const run = runOf(ROWS, 'k3f9a');
  assert.equal(run.length, RUN_LENGTH);
  assert.equal(new Set(run.map(([id]) => id)).size, RUN_LENGTH);
  run.forEach(([, , , rating], place) => assert.ok(Math.abs(rating - levelOf(place)) <= 200, `${place}: ${rating} for ${levelOf(place)}`));
  for (const seed of ['k3f9a', '1', 'zzz', 'abc12']) runOf(ROWS, seed).reduce((before, puzzle) => { assert.ok(puzzle[3] >= before[3], 'never easier than the one before'); return puzzle; });
  assert.ok(run[0]![3] < 500 && run[20]![3] > 1000 && run[RUN_LENGTH - 1]![3] > 2600);
  assert.deepEqual(runOf(ROWS, 'k3f9a'), run);
  assert.notDeepEqual(runOf(ROWS, 'k3f9b').slice(0, 5), run.slice(0, 5));
});

test('a run is sent as a link, and a broken link is no run', () => {
  const seed = newSeed(() => 0.999999999);
  assert.deepEqual(sentRun(new URL(runPath(seed, 17), 'https://example.test').search), { seed, solved: 0, skippedAt: null, beat: 17 });
  assert.equal(sentRun('?run=abc')!.beat, null);
  assert.equal(sentRun('?run=abc&beat=999')!.beat, null);
  for (const broken of ['', '?beat=3', '?run=', '?run=<b>', '?run=12345678']) assert.equal(sentRun(broken), null);
  assert.deepEqual(parseRoute('/puzzles/streak'), { name: 'puzzle-run', of: 'streak' });
});

test('an open run and the best one are remembered, and nonsense in their place is ignored', () => {
  const win = fakeWindow(), run = { seed: 'abc', solved: 4, skippedAt: 2, beat: null };
  saveStreaks(win, { best: 9, before: 7, run });
  assert.deepEqual(readStreaks(win), { best: 9, before: 7, run });
  assert.equal(placeOf(run), 5);
  for (const text of ['no', '{"best":-1,"run":{"seed":"A B"}}', '{"run":null}', 'null']) assert.deepEqual(readStreaks(fakeWindow({ 'morphy.streak': text })), { best: 0, before: 0, run: null });
});

test('puzzles are remembered for each player, the latest try counts, and old records are still read', () => {
  const win = fakeWindow({ 'morphy.practice.me.bankSolved': 'a,b', 'morphy.practice.me.bankMissed': 'c' });
  assert.deepEqual([...readBank(win, 'me').solved], ['a', 'b']);
  rememberPuzzle(win, 'me', 'c', true);
  rememberPuzzle(win, 'me', 'a', false);
  const { solved, missed, played } = readBank(win, 'me');
  assert.deepEqual([[...solved], [...missed], [...played]], [['b', 'c'], ['a'], ['b', 'c', 'a']]);
  assert.equal(readBank(win, undefined).solved.size, 0);
  assert.equal(bankRecord(parseBank('a|b|a,b')), 'a|b|a,b');
});

test('every theme has puzzles, a name and an address, and a named mate ends in mate', () => {
  for (const [theme] of motifs) {
    const puzzles = puzzlesOf(ROWS, theme);
    assert.ok(puzzles.length > 5, theme);
    assert.ok(puzzles.every((puzzle, i) => !i || puzzles[i - 1]![3] <= puzzle[3]));
    for (const arabic of [true, false]) assert.ok(themeName(theme, arabic) && puzzleNote(theme, arabic, theme).length > 40, theme);
    const route = { name: 'puzzle-run', of: 'theme', theme } as const;
    assert.deepEqual(parseRoute(routeToPath(route)), route);
    if (!theme.endsWith('Mate')) continue;
    for (const [, fen, line] of puzzles) {
      const end = line.reduce((position, uci) => position.play(position.legalMoves().find((move) => position.toUci(move) === uci)!), Position.fromFen(fen)).status();
      assert.ok(end.over && end.reason === 'checkmate', `${theme} ${fen}`);
    }
  }
  assert.equal(new Set(motifs.map(([theme]) => theme)).size, motifs.length);
  assert.ok(!isTheme('long') && themeName('long', false) === '');
  assert.deepEqual(parseRoute('/puzzles/themes/long'), { name: 'not-found' });
});

test('a note speaks of the most telling theme', () => {
  assert.match(puzzleNote('endgame mate mateIn2 operaMate', false), /^Opera mate/);
  assert.match(puzzleNote('endgame mate mateIn2 operaMate', false, 'mateIn2'), /^Mate in two/);
});
