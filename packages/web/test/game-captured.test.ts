import { test } from 'node:test';
import assert from 'node:assert/strict';
import { materialOf, mountGameCaptured } from '../src/app/game-captured.js';
import { STARTING_FEN } from '../src/core/position.js';
import { FakeElement } from './support/analysis-fixtures.js';
import { createTestI18n } from './support/localization-dom.js';
import { arMessages } from '../src/i18n/catalog/ar.js';
import { enMessages } from '../src/i18n/catalog/en.js';

const NONE = { p: 0, n: 0, b: 0, r: 0, q: 0 };

test('nothing is captured at the start of any counted variant', () => {
  for (const [fen, variant] of [
    [STARTING_FEN, 'standard'], [STARTING_FEN, 'atomic'],
    ['bqnbnrkr/pppppppp/8/8/8/8/PPPPPPPP/BQNBNRKR w KQkq - 0 1', 'chess960'],
    ['8/8/8/8/8/8/krbnNBRK/qrbnNBRQ w - - 0 1', 'racingkings'],
  ] as const) {
    assert.deepEqual(materialOf(fen, variant), { lost: { w: NONE, b: NONE }, lead: 0 }, variant);
  }
});

test('lost pieces and the lead are read off the position', () => {
  // White has lost a knight and a pawn, Black a rook.
  const material = materialOf('1nbqkbnr/pppppppp/8/8/8/8/PPPPPPP1/R1BQKBNR w KQk - 0 9', 'standard');
  assert.deepEqual(material, { lost: { w: { ...NONE, p: 1, n: 1 }, b: { ...NONE, r: 1 } }, lead: 1 });
});

test('a promoted pawn is not a captured pawn', () => {
  const material = materialOf('4k3/8/8/8/8/8/PPPPPPP1/RNBQKBNQ w Q - 0 30', 'standard');
  assert.deepEqual(material?.lost.w, { ...NONE, r: 1 }, 'the eighth pawn became the second queen');
});

test('variants whose captures come back or whose armies differ are left out', () => {
  assert.equal(materialOf(`${STARTING_FEN.split(' ')[0]}[Pp] w KQkq - 0 1`, 'crazyhouse'), null);
  assert.equal(materialOf('rnbqkbnr/pppppppp/8/1PP2PP1/PPPPPPPP/PPPPPPPP/PPPPPPPP/PPPPPPPP w kq - 0 1', 'horde'), null);
});

test('each side shows what it took, only the leader shows the lead, and both follow the language', () => {
  const hosts = new Map(['captured-white', 'captured-black'].map((id) => [id, new FakeElement(id)]));
  const doc = {
    getElementById: (id: string) => hosts.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
  } as unknown as Document;
  const i18n = createTestI18n({ catalogs: { en: enMessages, ar: arMessages } });
  const view = mountGameCaptured({ doc, i18n });
  const [white, black] = [hosts.get('captured-white')!, hosts.get('captured-black')!];
  view.setPosition('1nbqkbnr/pp1ppppp/8/8/8/8/PPPPPPP1/R1BQKBNR w KQk - 0 9', 'standard');
  assert.equal(white.getAttribute('aria-label'), 'Captured: pawn ×1 · rook ×1. Ahead by 2');
  assert.equal(black.getAttribute('aria-label'), 'Captured: pawn ×1 · knight ×1');
  i18n.setLocale('ar');
  view.relocalize();
  assert.match(white.getAttribute('aria-label') ?? '', /القطع المأكولة: بيدق ×1 · رخ ×1\. متقدم بفارق 2/);
  view.setPosition(STARTING_FEN, 'standard');
  assert.equal(white.getAttribute('role'), null);
  assert.equal(white.children.length, 0);
});
