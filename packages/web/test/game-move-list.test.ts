import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountGameMoveList } from '../src/app/game-move-list.js';
import { FakeElement } from './support/analysis-fixtures.js';

const move = (ply: number, san: string) => ({ ply, san, uci: 'e2e4', by: ply % 2 ? 'w' as const : 'b' as const });

function setup() {
  const section = new FakeElement('game-moves');
  const list = Object.assign(new FakeElement('game-move-list'), { scrollTop: 0, scrollHeight: 640 });
  section.hidden = true;
  const doc = {
    getElementById: (id: string) => ({ 'game-moves': section, 'game-move-list': list })[id] ?? null,
    createElement: () => new FakeElement(),
  } as unknown as Document;
  const view = mountGameMoveList(doc);
  const rows = (): string[][] => list.children.map((row) => row.children.map((cell) => cell.textContent));
  return { section, list, view, rows };
}

test('moves are paired by full move and the newest is current and scrolled into view', () => {
  const { section, list, view, rows } = setup();
  view.setMoves([]);
  assert.equal(section.hidden, true, 'an empty game shows no empty panel');
  view.setMoves([move(1, 'e4'), move(2, 'd5'), move(3, 'exd5')]);
  assert.equal(section.hidden, false);
  assert.deepEqual(rows(), [['1.', 'e4', 'd5'], ['2.', 'exd5']]);
  const current = list.children.flatMap((row) => row.children).filter((cell) => cell.getAttribute('aria-current'));
  assert.deepEqual(current.map((cell) => cell.textContent), ['exd5']);
  assert.equal(list.scrollTop, 640);
});

test('a ledger that starts with a Black move keeps White’s place instead of shifting it', () => {
  const { view, rows } = setup();
  view.setMoves([move(4, 'Nf6'), move(5, 'd4')]);
  assert.deepEqual(rows(), [['2.', '…', 'Nf6'], ['3.', 'd4']]);
});

test('an authoritative snapshot replaces the list rather than appending to it', () => {
  const { section, view, rows } = setup();
  view.setMoves([move(1, 'e4'), move(2, 'e5')]);
  view.setMoves([move(1, 'd4')]);
  assert.deepEqual(rows(), [['1.', 'd4']]);
  view.setMoves([]);
  assert.equal(section.hidden, true);
});
