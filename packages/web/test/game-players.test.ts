import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENGINE_BOT_USER_IDS } from '@chess-platform/game';
import { mountGamePlayers } from '../src/app/game-players.js';
import { FakeElement } from './support/analysis-fixtures.js';
import { createTestI18n } from './support/localization-dom.js';

function setup() {
  const elements = new Map(['player-white', 'player-black'].map((id) => [id, new FakeElement(id)]));
  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: () => new FakeElement(),
  } as unknown as Document;
  const i18n = createTestI18n();
  const view = mountGamePlayers({ doc, i18n });
  const text = (id: string): string[] => elements.get(id)!.children.map((child) => child.textContent);
  return { elements, i18n, view, text };
}

const PEOPLE = { white: 'u1', black: 'u2' };

test('both players are named with a whole rating, each in its own direction', () => {
  const { elements, view, text } = setup();
  view.setPlayers(PEOPLE);
  view.setInfo({ whiteHandle: 'alice', whiteRating: 1612.4, blackHandle: 'سيد', blackRating: 1499.6 });
  assert.deepEqual(text('player-white'), ['alice', '1612']);
  assert.deepEqual(text('player-black'), ['سيد', '1500']);
  assert.equal(elements.get('player-white')!.hidden, false);
  assert.equal(elements.get('player-black')!.children[0]!.getAttribute('dir'), 'auto');
  assert.equal(elements.get('player-black')!.children[1]!.getAttribute('dir'), 'ltr');
});

test('a player with no rating in this pool shows a name only, and an unknown name stays hidden', () => {
  const { elements, view, text } = setup();
  view.setPlayers(PEOPLE);
  assert.equal(elements.get('player-white')!.hidden, true, 'nothing is guessed before the lookup');
  view.setInfo({ whiteHandle: 'alice', whiteRating: null, blackHandle: null, blackRating: null });
  assert.deepEqual(text('player-white'), ['alice']);
  assert.equal(elements.get('player-black')!.hidden, true);
});

test('an engine opponent is named by its level in the current language, never by its account', () => {
  const { i18n, view, text } = setup();
  view.setPlayers({ white: 'u1', black: ENGINE_BOT_USER_IDS.club });
  assert.deepEqual(text('player-black'), ['Computer · Club'], 'known without any lookup');
  view.setInfo({ whiteHandle: 'alice', whiteRating: null, blackHandle: 'gambit-club', blackRating: null });
  assert.deepEqual(text('player-black'), ['Computer · Club']);
  i18n.setLocale('ar');
  view.relocalize();
  assert.deepEqual(text('player-black'), [`${i18n.t('game.presence.computer')} · ${i18n.t('bot.level.club')}`]);
});
