import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENGINE_BOT_USER_IDS } from '@chess-platform/game';
import { BOT_ENGINES, BOT_STEPS, botLevelOf, botName } from '../src/app/bot-levels.js';
import { createTestI18n } from './support/localization-dom.js';

test('every engine has an account for each of its eight levels', () => {
  assert.equal(BOT_STEPS.length, 8);
  for (const engine of BOT_ENGINES) for (const step of BOT_STEPS) {
    const id = ENGINE_BOT_USER_IDS[`${engine}-${step}`];
    assert.equal(botLevelOf(id), `${engine}-${step}`);
  }
  assert.equal(botLevelOf('someone-else'), undefined);
});

test('an opponent is called by its engine and level, and the older ones by the name they had', () => {
  const i18n = createTestI18n();
  assert.equal(botName('stockfish-3', i18n), 'Stockfish level 3');
  assert.equal(botName('leela-8', i18n), 'Leela level 8');
  assert.equal(botName('club', i18n), 'Computer · Club');
});
