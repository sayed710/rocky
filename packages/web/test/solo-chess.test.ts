import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captures, countPieces, dayBoard, levelBoard, levelSize, odds, pieceAt, rushBoard, soloFen, solution, squareName, squareOf, take, type SoloBoard } from '../src/app/solo-chess.js';
import { parseRoute, routeToPath } from '../src/app/router.js';
import { clearedDay, clearedLevel, daysRunning, openLevel, readSolo, rushed } from '../src/app/solo-progress.js';

const ROLES = 'pnbrqk';
/** `Qd1` has both moves left, `Qd1:0` none. */
function board(...pieces: string[]): SoloBoard {
  const squares = Array<string>(64).fill('.');
  for (const text of pieces) squares[squareOf(text.slice(1, 3))] = String.fromCharCode(97 + ROLES.indexOf(text[0]!.toLowerCase()) * 3 + Number(text[4] ?? 2));
  return squares.join('');
}
const named = (of: SoloBoard): string[] => captures(of).map(([from, to]) => squareName(from) + squareName(to)).sort();

test('every move takes the first piece in its way, never the king, and a pawn takes forwards', () => {
  assert.deepEqual(named(board('Ra1', 'Pa4', 'Na7', 'Kc1')), ['a1a4']);
  assert.deepEqual(named(board('Pd4', 'Ne5', 'Nc3')), ['d4e5']);
  assert.deepEqual(named(board('Kd4', 'Pd5')), ['d4d5']);
  assert.deepEqual(named(board('Nb1', 'Pd2', 'Ph8')), ['b1d2']);
  assert.deepEqual(named(board('Bh1', 'Pa8')), ['h1a8'], 'nothing goes round the edge');
  assert.deepEqual(named(board('Pd7', 'Ne8')), [], 'nothing is promoted');
});

test('a piece takes twice and then stands still', () => {
  const after = take(take(board('Qd1', 'Pd4', 'Pd7', 'Ph3'), [squareOf('d1'), squareOf('d4')]), [squareOf('d4'), squareOf('d7')]);
  assert.deepEqual(pieceAt(after, squareOf('d7')), { role: 'q', left: 0 });
  assert.deepEqual(named(after), []);
  assert.equal(solution(after), null);
  assert.equal(soloFen(after), '8/3q4/8/8/8/7P/8/8 w - - 0 1');
});

test('the odds are what somebody who guesses has', () => {
  assert.equal(odds(board('Ra1', 'Pa4', 'Pa7')), 1);
  // The rook or the bishop may take on a8 and be taken there; the rook on h1 is out of reach of a8.
  assert.equal(odds(board('Ra1', 'Bh1', 'Na8')), 2 / 3);
  assert.equal(odds(board('Ra1', 'Bh2')), 0);
});

test('every board that is made can be cleared, has the size asked for, and is the same each time', () => {
  const made = [...[1, 4, 9, 16, 30, 50, 70, 100, 140, 200, 999].map((level) => [levelBoard(level), levelSize(level)] as const), ...[20800, 20801, 20802, 20803].map((day) => [dayBoard(day), 0] as const), [rushBoard(5, 0), 3] as const];
  for (const [one, size] of made) {
    if (size) assert.equal(countPieces(one), size);
    const way = solution(one)!;
    assert.equal(way.length, countPieces(one) - 1);
    assert.equal(countPieces(way.reduce(take, one)), 1);
    for (let square = 0; square < 64; square++) if (pieceAt(one, square)?.role === 'p') assert.ok(square >= 8 && square < 56, 'no pawn on the last ranks');
  }
  assert.equal(levelBoard(12), levelBoard(12));
  assert.notEqual(levelBoard(12), levelBoard(13));
  assert.equal(soloFen(levelBoard(1)), soloFen(levelBoard(1)));
});

test('the three ways to play have an address each', () => {
  for (const [path, mode] of [['/solo', 'levels'], ['/solo/today', 'today'], ['/solo/rush', 'rush']] as const) {
    assert.deepEqual(parseRoute(path), { name: 'solo', mode });
    assert.equal(routeToPath({ name: 'solo', mode }), path);
  }
  for (const path of ['/solo/levels', '/solo/x', '/solo/rush/1']) assert.equal(parseRoute(path).name, 'not-found');
});

test('what was cleared is remembered, with and without help, and damage is ignored', () => {
  const store = new Map<string, string>();
  const win = { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } } as unknown as Window;
  clearedLevel(win, 1, true);
  clearedLevel(win, 2, false);
  clearedLevel(win, 4, false);
  clearedDay(win, 99);
  clearedDay(win, 100);
  rushed(win, 7);
  rushed(win, 3);
  const known = readSolo(win);
  assert.equal(openLevel(known), 3);
  assert.deepEqual([...known.clean], [2, 4]);
  assert.equal(known.rush, 7);
  assert.equal(daysRunning(known, 101), 2);
  assert.equal(daysRunning(known, 102), 0);
  store.set('morphy.solo', '{"done":[1,"2",-4],"rush":"9"}');
  assert.deepEqual([...readSolo(win).done], [1]);
  assert.equal(readSolo(win).rush, 0);
  store.set('morphy.solo', 'nonsense');
  assert.equal(openLevel(readSolo(win)), 1);
});
