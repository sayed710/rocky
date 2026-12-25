import test from 'node:test';
import assert from 'node:assert/strict';
import { boardArrow } from '../src/ui/board-arrow.js';

/** Where the arrow's points land on the board once its transform is applied. */
function corners(x: number, y: number, dx: number, dy: number): Array<[number, number]> {
  const { transform, d } = boardArrow(x, y, dx, dy);
  const turn = Number(/rotate\((.*)\)/.exec(transform)![1]) * Math.PI / 180;
  const out: Array<[number, number]> = [];
  let px = 0, py = 0;
  for (const [, letter, a, b] of d.matchAll(/([MLHV])(-?[\d.]+)(?: (-?[\d.]+))?/g)) {
    if (letter === 'H') px = Number(a);
    else if (letter === 'V') py = Number(a);
    else { px = Number(a); py = Number(b); }
    out.push([
      Math.round(x + px * Math.cos(turn) - py * Math.sin(turn)),
      Math.round(y + px * Math.sin(turn) + py * Math.cos(turn)),
    ]);
  }
  return out;
}

test('an arrow points at the centre of the square it reaches, in all directions', () => {
  for (const [dx, dy] of [[100, 0], [0, -700], [-300, 300], [200, 100], [200, -100], [-200, 100], [-200, -100], [100, 200], [-100, 200], [100, -200], [-100, -200]] as const) {
    const points = corners(350, 350, dx, dy);
    assert.ok(points.some(([x, y]) => x === 350 + dx && y === 350 + dy), `${dx},${dy}`);
  }
});

test("a knight's arrow goes two squares, then turns", () => {
  const points = corners(650, 750, -100, -200);
  // The outer corner of the turn lies beyond the square two ranks ahead.
  assert.ok(points.some(([x, y]) => x === 661 && y === 539));
});
