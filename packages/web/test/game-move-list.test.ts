import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountGameMoveList } from '../src/app/game-move-list.js';
import { gamePositions } from '../src/app/replay.js';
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

function setupStepping() {
  const elements = new Map(['game-moves', 'game-move-list', 'move-nav', 'move-first', 'move-previous', 'move-next', 'move-last']
    .map((id) => [id, new FakeElement(id)]));
  const doc = { getElementById: (id: string) => elements.get(id) ?? null, createElement: () => new FakeElement() } as unknown as Document;
  const steps: number[] = [];
  const view = mountGameMoveList(doc, (index) => { steps.push(index); view.select(index); });
  const key = (name: string): void => elements.get('game-moves')!.listeners['keydown']!
    .forEach((fn) => fn({ key: name, preventDefault() {} } as unknown as Event));
  const current = (): string | undefined => elements.get('game-move-list')!.children
    .flatMap((row) => row.children).find((cell) => cell.getAttribute('aria-current'))?.textContent;
  return { elements, view, steps, key, current };
}

test('moves step only once their positions are known, and never past either end', () => {
  const { elements, view, steps, key, current } = setupStepping();
  view.setMoves([move(1, 'e4'), move(2, 'e5'), move(3, 'Nf3')]);
  key('ArrowLeft');
  elements.get('move-previous')!.click();
  assert.deepEqual(steps, []);
  assert.equal(elements.get('move-nav')!.hidden, true);

  view.setSteppable(true);
  assert.equal(elements.get('move-nav')!.hidden, false);
  key('ArrowRight');
  assert.deepEqual(steps, [], 'already at the end');
  key('ArrowLeft');
  assert.equal(current(), 'e5');
  key('Home');
  assert.equal(current(), undefined, 'the start belongs to no move');
  elements.get('move-previous')!.click();
  elements.get('game-move-list')!.children[1]!.children[1]!.click();
  assert.deepEqual(steps, [2, 0, 3]);
});

test('the same moves arriving again keep the reader on the move they picked', () => {
  const { view, key, current } = setupStepping();
  const moves = [move(1, 'e4'), move(2, 'e5')];
  view.setMoves(moves);
  view.setSteppable(true);
  key('ArrowLeft');
  view.setMoves([...moves]);
  assert.equal(current(), 'e4');
});

test('a game is replayed only when it arrives at the position the server ended on', () => {
  const ledger = [{ ply: 1, uci: 'e2e4', san: 'e4', by: 'w' as const }];
  const start = gamePositions([], 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  assert.equal(start.length, 1);
  assert.deepEqual(gamePositions(ledger, start[0]!.fen), [], 'a different ending');
  assert.deepEqual(gamePositions([{ ...ledger[0]!, uci: 'e2e5' }], start[0]!.fen), [], 'an impossible move');
});

test('stepping centres the current move by its place inside the list, wherever the list sits', () => {
  const { elements, view } = setupStepping();
  const list = Object.assign(elements.get('game-move-list')!, { scrollTop: 0, scrollHeight: 640, clientHeight: 100, offsetTop: 220 });
  view.setSteppable(true);
  view.setMoves(Array.from({ length: 40 }, (_, i) => move(i + 1, `m${i + 1}`)));
  Object.assign(list.children[14]!.children[1]!, { offsetTop: 300, offsetHeight: 30 });
  view.select(29);
  assert.equal(list.scrollTop, 265);
  view.select(0);
  assert.equal(list.scrollTop, 0);
});
