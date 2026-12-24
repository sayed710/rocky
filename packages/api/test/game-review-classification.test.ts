import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyGameReviewMove, offersMaterial, summarizeGameReview } from '../src/game-review/classification.js';

type Evidence = Parameters<typeof classifyGameReviewMove>[0];

/** Classify one move that is ordinary in every way a case does not override. */
function classify(evidence: Partial<Evidence> = {}) {
  return classifyGameReviewMove({
    isBook: false, isBest: false, offeredMaterial: false, isRecapture: false,
    winBefore: 0.55, winAfter: 0.55, winAlternative: null, winBeforeOpponentMove: null,
    ...evidence,
  });
}

test('the review summary counts every public classification, absent ones as zero', () => {
  assert.deepEqual(summarizeGameReview([{ classification: 'best' }, { classification: 'best' }, { classification: 'miss' }]), {
    brilliant: 0, great: 0, best: 2, excellent: 0, good: 0, book: 0,
    inaccuracy: 0, mistake: 0, miss: 1, blunder: 0, missed_win: 0,
  });
});

test('the loss ladder is measured in expected points', () => {
  const lost = (loss: number) => classify({ winBefore: 0.6, winAfter: 0.6 - loss });
  assert.equal(lost(-0.1), 'excellent');
  assert.equal(lost(0.019), 'excellent');
  assert.equal(lost(0.021), 'good');
  assert.equal(lost(0.049), 'good');
  assert.equal(lost(0.051), 'inaccuracy');
  assert.equal(lost(0.099), 'inaccuracy');
  assert.equal(lost(0.101), 'mistake');
  assert.equal(lost(0.199), 'mistake');
  assert.equal(lost(0.201), 'blunder');
});

test('a book move is book before anything else, and the engine choice is never an error', () => {
  assert.equal(classify({ isBook: true, winBefore: 0.9, winAfter: 0.1 }), 'book');
  assert.equal(classify({ isBook: true, isBest: true, offeredMaterial: true }), 'book');
  assert.equal(classify({ isBest: true }), 'best');
  assert.equal(classify({ isBest: true, winBefore: 0.6, winAfter: 0.45 }), 'best');
});

test('brilliant is a sound sacrifice by a mover who was not completely winning without it', () => {
  const sacrifice = { isBest: true, offeredMaterial: true, winBefore: 0.75, winAfter: 0.75, winAlternative: 0.72 };
  assert.equal(classify(sacrifice), 'brilliant');
  assert.equal(classify({ ...sacrifice, offeredMaterial: false }), 'best');
  assert.equal(classify({ ...sacrifice, isBest: false, winAfter: 0.74 }), 'brilliant', 'nearly best is enough');
  assert.equal(classify({ ...sacrifice, isBest: false, winAfter: 0.72 }), 'good');
  assert.equal(classify({ ...sacrifice, winBefore: 0.49, winAfter: 0.49 }), 'best', 'still in a bad position');
  assert.equal(classify({ ...sacrifice, winBefore: 1, winAfter: 1, winAlternative: 0.96 }), 'brilliant');
  assert.equal(classify({ ...sacrifice, winBefore: 1, winAfter: 1, winAlternative: 0.98 }), 'best');
  assert.equal(classify({ ...sacrifice, winAlternative: null }), 'best', 'a forced move, or one whose runner-up is unknown, was no choice');
  assert.equal(
    classify({ ...sacrifice, isBest: false, winBefore: 0.98, winAfter: 0.98, winAlternative: 0.8 }),
    'excellent',
    'the engine had a completely winning first choice without this sacrifice',
  );
});

test('great is the only move that keeps or reaches a better outcome', () => {
  const only = { isBest: true, winBefore: 0.55, winAfter: 0.55, winAlternative: 0.4 };
  assert.equal(classify(only), 'great', 'every other move loses');
  assert.equal(classify({ ...only, winBefore: 0.8, winAfter: 0.8, winAlternative: 0.6 }), 'great', 'only this move wins');
  assert.equal(classify({ ...only, winAlternative: 0.46 }), 'best', 'the runner-up is close enough');
  assert.equal(classify({ ...only, winBefore: 0.69, winAlternative: 0.5 }), 'best', 'equal either way');
  assert.equal(classify({ ...only, winBefore: 0.99, winAfter: 0.99, winAlternative: 0.8 }), 'best', 'winning either way');
  assert.equal(classify({ ...only, winBefore: 0.3, winAfter: 0.3, winAlternative: 0.05 }), 'best', 'losing either way');
  assert.equal(classify({ ...only, isRecapture: true }), 'best', 'taking back is not a find');
  assert.equal(classify({ ...only, winAlternative: null }), 'best', 'no runner-up, no evidence');
  assert.equal(classify({ ...only, isBest: false }), 'excellent');
});

test('miss is an opponent error left unpunished without falling into a lost position', () => {
  const gift = { winBeforeOpponentMove: 0.55, winBefore: 0.75, winAfter: 0.54 };
  assert.equal(classify(gift), 'miss');
  assert.equal(classify({ ...gift, winBeforeOpponentMove: 0.7 }), 'blunder', 'the advantage was already there');
  assert.equal(classify({ ...gift, winBeforeOpponentMove: null }), 'blunder', 'nothing shows an opponent error');
  assert.equal(classify({ ...gift, winBeforeOpponentMove: 0.4, winBefore: 0.65, winAfter: 0.5 }), 'mistake', 'the gift was not a good position');
  assert.equal(classify({ ...gift, winAfter: 0.67 }), 'inaccuracy', 'most of the gift was kept');
  assert.equal(classify({ ...gift, winAfter: 0.4 }), 'blunder', 'now losing');
});

test('missed_win is a held win thrown away, after miss has claimed the fresh gifts', () => {
  assert.equal(classify({ winBefore: 0.85, winAfter: 0.55 }), 'missed_win');
  assert.equal(classify({ winBefore: 0.85, winAfter: 0.1 }), 'missed_win');
  assert.equal(classify({ winBefore: 0.85, winAfter: 0.62 }), 'blunder', 'still clearly better');
  assert.equal(classify({ winBefore: 0.78, winAfter: 0.5 }), 'blunder', 'was not winning clearly');
  assert.equal(classify({ winBeforeOpponentMove: 0.5, winBefore: 0.85, winAfter: 0.55 }), 'miss');
  assert.equal(classify({ winBeforeOpponentMove: 0.5, winBefore: 0.85, winAfter: 0.1 }), 'missed_win');
});

test('only a real net loss of material counts as an offer', () => {
  const cases: readonly [string, string, string, boolean][] = [
    ['a knight left to a pawn', '4k3/8/4p3/8/8/2N5/8/4K3 w - - 0 1', 'c3d5', true],
    ['a bishop for a pawn', '6k1/7p/8/8/8/3B4/8/4K3 w - - 0 1', 'd3h7', true],
    ['the exchange', '4k3/8/3p4/2n5/8/8/8/2R1K3 w - - 0 1', 'c1c5', true],
    ['a queen trade', '3qk3/8/8/8/8/8/8/3QK3 w - - 0 1', 'd1d8', false],
    ['a minor piece trade', '4k3/1p6/2n5/1B6/8/8/8/4K3 w - - 0 1', 'b5c6', false],
    ['a defended knight only a queen can take', '3qk3/8/8/8/4P3/2N5/8/4K3 w - - 0 1', 'c3d5', false],
    ['a knight only a pinned pawn attacks', '4k3/8/4p3/8/8/2N5/8/4R1K1 w - - 0 1', 'c3d5', false],
    ['a pawn', '4k3/8/4p3/8/2P5/8/8/4K3 w - - 0 1', 'c4c5', false],
  ];
  for (const [name, fen, uci, expected] of cases) {
    assert.equal(offersMaterial(fen, uci, 'standard'), expected, name);
  }
  assert.equal(offersMaterial(cases[0]![1], 'c3d5', 'atomic'), false, 'captures mean something else in atomic');
  assert.equal(offersMaterial('not a position', 'c3d5', 'standard'), false);
});
