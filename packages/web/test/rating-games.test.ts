import test from 'node:test';
import assert from 'node:assert/strict';
import { arenasOf, drawGame, gameOf, guessed, marks, ratingOf, readGuesses, roundOver, type RatedGame } from '../src/app/rating-games.js';
import { lineEnd, parsePgn } from '../src/app/move-tree.js';
import { parseRoute, routeToPath } from '../src/app/router.js';

const MOVES = Array.from({ length: 8 }, () => 'Nf3 Nf6 Ng1 Ng8').join(' ');
const raw = (over: object = {}) => ({
  id: 'abcd1234', variant: 'standard', status: 'resign', winner: 'white', moves: MOVES, clock: { initial: 300, increment: 3 }, clocks: [30_000, 29_950, 365_000],
  players: { white: { user: { name: 'Ann"a' }, rating: 1500 }, black: { user: { name: 'Omar' }, rating: 1601 } }, opening: { name: 'Réti Opening' }, ...over,
});

test('a finished game between equals becomes a file with clocks', () => {
  const game = gameOf(raw())!;
  assert.equal(ratingOf(game), 1551);
  assert.deepEqual([game.winner, game.ending, game.pace, game.speed], ['white', 'resign', '5+3', 'blitz']);
  const { root, tags } = parsePgn(game.pgn);
  assert.equal(lineEnd(root).ply, 32);
  assert.equal(root.children[0]!.clock, 300);
  assert.equal(root.children[0]!.children[0]!.children[0]!.clock, 3650);
  assert.deepEqual([tags['White'], tags['BlackElo'], tags['Result'], tags['Opening']], ['Anna', '1601', '1-0', 'Réti Opening']);
});

test('games that cannot be guessed fairly are left out', () => {
  const players = (white: object) => ({ players: { ...raw().players, white: { user: { name: 'Anna' }, rating: 1500, ...white } } });
  for (const bad of [{ status: 'aborted' }, { variant: 'atomic' }, { moves: 'e4 e5' }, { id: '../../x' }, players({ rating: 1200 }), players({ rating: '1500' }), players({ berserk: true }), players({ provisional: true }), players({ user: null }),
    { players: { white: { user: { name: 'A' }, rating: 2700 }, black: { user: { name: 'B' }, rating: 2720 } } }]) {
    assert.equal(gameOf(raw(bad)), null, JSON.stringify(bad));
  }
  assert.equal(gameOf(null), null);
  assert.equal(gameOf('nonsense'), null);
  assert.equal(gameOf(raw({ status: 'stalemate', winner: undefined }))!.ending, 'draw');
  assert.equal(gameOf(raw({ clock: { initial: 600, increment: 0 } }))!.speed, 'rapid');
});

test('only rated arenas of ordinary chess that are slow enough are asked', () => {
  const arena = (over: object) => ({ id: 'arena001', rated: true, variant: { key: 'standard' }, clock: { limit: 300 }, nbPlayers: 50, ...over });
  const answer = {
    created: [arena({ id: 'notyet01' })],
    started: [arena({ maxRating: { rating: 1500 } }), arena({ clock: { limit: 60 } }), arena({ nbPlayers: 3 }), arena({ rated: false })],
    finished: [arena({ id: 'arena002', winner: { id: 'best' } }), arena({ position: { fen: 'x' } }), arena({ variant: { key: 'chess960' } }), arena({ id: 'a/../b' })],
  };
  assert.deepEqual(arenasOf(answer), [{ id: 'arena001', open: false, winner: null }, { id: 'arena002', open: true, winner: 'best' }]);
  assert.deepEqual(arenasOf('nonsense'), []);
});

test('every strength is as likely as another, and a game is not shown twice while there are others', () => {
  const game = (id: string, rating: number): RatedGame => ({ ...gameOf(raw())!, id, white: { name: 'a', rating }, black: { name: 'b', rating } });
  const pool = [game('a', 800), game('b', 1500), game('c', 1510), game('d', 1520), game('e', 2300)];
  const draw = (random: number, seen: readonly string[] = []): string | undefined => drawGame(pool, new Set(seen), () => random)?.id;
  assert.deepEqual([draw(0), draw(0.475), draw(0.99)], ['a', 'c', 'e']);
  assert.equal(draw(1, ['e']), 'd');
  assert.equal(draw(0, ['a', 'b', 'c', 'd', 'e']), undefined, 'a guessed game is not guessed again');
  assert.equal(drawGame([], new Set()), null);
});

test('points fall with the distance', () => {
  assert.deepEqual([0, 50, 51, 275, 500, 900].map((off) => marks(1500 + off, 1500)), [100, 100, 99, 50, 0, 0]);
  assert.equal(marks(1300, 1500), marks(1700, 1500));
});

test('the browser remembers how the guesses went, and forgets nonsense', () => {
  const store = new Map<string, string>();
  const win = { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) } } as unknown as Window;
  guessed(win, 'one', 1700, 1500);
  const { games, off, high, seen } = guessed(win, 'two', 1400, 1500);
  assert.deepEqual({ games, off, high, seen }, { games: 2, off: 300, high: 100, seen: ['one', 'two'] });
  assert.equal(roundOver(win, 320).best, 320);
  assert.equal(roundOver(win, 100).best, 320);
  for (const broken of ['nonsense', '{"games":"9","seen":[1,"ok"]}', 'null']) {
    store.set('morphy.ratingGuess', broken);
    assert.equal(readGuesses(win).games, 0);
  }
});

test('the page has its address', () => {
  assert.deepEqual(parseRoute('/guess-the-rating'), { name: 'rating-guess' });
  assert.equal(routeToPath({ name: 'rating-guess' }), '/guess-the-rating');
});
