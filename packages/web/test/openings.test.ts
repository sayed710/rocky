import test from 'node:test';
import assert from 'node:assert/strict';
import { Position } from '@chess-platform/core';
import { OPENING_GROUPS, OPENINGS } from '../src/app/opening-catalog.js';
import { lineKey, numbered, openingSteps, otherLine, sharedMoves } from '../src/app/opening-play.js';
import { rememberSolved, solvedIn } from '../src/app/practice-progress.js';
import { parseRoute, routeToPath } from '../src/app/router.js';

test('every line is legal, ends with a move of the player, and is named and explained once in both languages', () => {
  assert.equal(new Set(OPENINGS.map(({ id }) => id)).size, OPENINGS.length);
  const keys = OPENINGS.flatMap((opening) => opening.lines.map((line) => lineKey(opening, line)));
  assert.equal(new Set(keys).size, keys.length);
  for (const { name } of OPENING_GROUPS) assert.ok(name.every(Boolean));
  for (const opening of OPENINGS) {
    const { id, side, lines, name, idea } = opening;
    assert.ok(name.every(Boolean) && idea.every(Boolean) && lines.length > 1, id);
    assert.equal(new Set(lines.map(({ moves }) => moves.join(' '))).size, lines.length, id);
    for (const line of lines) {
      const steps = openingSteps(line.moves), label = lineKey(opening, line);
      assert.deepEqual(steps.map(({ san }) => san), line.moves, label);
      assert.equal(Position.fromFen(steps.at(-1)!.fen).turn, side === 'w' ? 'b' : 'w', label);
      assert.ok(line.name.every(Boolean) && line.idea.every(Boolean), label);
    }
    // No line is the beginning of another: it would end with nothing new.
    for (const a of lines) for (const b of lines) assert.ok(a === b || a.moves.some((san, ply) => b.moves[ply] !== san), id);
    assert.ok(sharedMoves(opening).length > 0, id);
    assert.deepEqual(parseRoute(routeToPath({ name: 'opening', id })), { name: 'opening', id });
  }
  assert.equal(OPENING_GROUPS[0]!.name[1], 'الأبيض مع \u20661.e4\u2069', 'a numbered move reads from left to right');
  for (const [name, move] of [['Declined with 2…Bc5', '2…Bc5'], ['With an early …Qb6', '…Qb6']]) {
    const line = OPENINGS.flatMap(({ lines }) => lines).find((l) => l.name[0] === name);
    assert.ok(line?.name[1].includes(`\u2066${move}\u2069`), name);
  }
  assert.deepEqual(parseRoute('/openings/nothing'), { name: 'not-found' });
});

test('an opening is shown where its lines part, and a move of another line is known as one', () => {
  const italian = OPENINGS.find(({ id }) => id === 'italian')!;
  const [quiet, centre] = italian.lines;
  assert.equal(numbered(sharedMoves(italian)), '1.e4 e5 2.Nf3 Nc6 3.Bc4');
  assert.equal(quiet!.moves[8], 'd3');
  assert.equal(otherLine(italian, quiet!, 8, 'd4'), centre);
  assert.equal(otherLine(italian, quiet!, 8, 'a3'), undefined);
  assert.equal(otherLine(italian, quiet!, 6, 'Ng5'), undefined, 'the Two Knights left it earlier');
});

test('what was learned without help is kept, and nothing broken is read', () => {
  const kept = new Map<string, string>();
  const win = { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } }, dispatchEvent: () => true } as unknown as Window;
  rememberSolved(win, 'openings', 'a', 2);
  rememberSolved(win, 'openings', 'a', 1);
  rememberSolved(win, 'openings', 'b', 1);
  assert.deepEqual([...solvedIn(win, 'openings')], [['a', 2], ['b', 1]]);
  assert.equal(solvedIn(win, 'endgames').size, 0);
  for (const broken of ['null', '{', '{"a":7,"b":"2"}']) {
    kept.set('morphy.openings', broken);
    assert.equal(solvedIn(win, 'openings').size, 0, broken);
  }
});
