import test from 'node:test';
import assert from 'node:assert/strict';
import { gradeMark, GRADE_COLORS } from '../src/ui/grade-mark.js';
import { createFakeDoc } from './support/localization-dom.js';
import type { FakeElement } from './support/localization-dom.js';

const drawn = (grade: string) => {
  const mark = gradeMark(createFakeDoc(), grade) as unknown as FakeElement;
  const [disc, glyph] = mark.children;
  return {
    mark, colour: disc!.getAttribute('fill'),
    glyph: glyph!.children.map((shape) => `${shape.getAttribute('d')}|${shape.getAttribute('cx')}`).join(' '),
  };
};

test('every grade has its own drawing, and only the two kinds of missed chance share one', () => {
  const grades = Object.keys(GRADE_COLORS);
  assert.equal(new Set(grades.map((grade) => drawn(grade).glyph)).size, grades.length - 1);
  assert.equal(drawn('miss').glyph, drawn('missed_win').glyph);
});

test('a mark is decoration for the name written beside it', () => {
  const { mark, colour } = drawn('brilliant');
  assert.equal(mark.getAttribute('aria-hidden'), 'true');
  assert.equal(mark.getAttribute('data-grade'), 'brilliant');
  assert.equal(colour, GRADE_COLORS['brilliant']);
});

test('a grade from a newer server is still drawn', () => {
  assert.ok(drawn('neutral').glyph);
});
