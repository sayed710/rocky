/** The header button that opens the sign-in card (ADR-0192). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountGuest } from '../src/app/guest.js';
import { createI18nManager } from '../src/i18n/index.js';
import { FakeElement, createFakeDoc } from './support/localization-dom.js';
import type { AuthSession } from '../src/app/auth-controller.js';

const member = { handle: 'rana', userId: 'u1' } as AuthSession;
const guest = { handle: 'Guest-1', userId: 'u2', guest: true } as AuthSession;

function setup(over: { hasCard?: boolean; startsOpen?: boolean } = {}) {
  const join = new FakeElement('button', 'auth-join');
  const status = new FakeElement('span', 'auth-status');
  const main = new FakeElement('main', 'app-main');
  const doc = createFakeDoc(new Map([['auth-join', join], ['auth-status', status], ['app-main', main]]));
  let toggles = 0;
  const panel = mountGuest(doc, createI18nManager(), {
    offered: false, hasCard: true, startsOpen: false, ...over, start: async () => null, onToggle: () => { toggles += 1; },
  });
  /** A click on a link in the page, and whether the browser still followed it. */
  const follow = (href: string): boolean => {
    let followed = true;
    main.dispatchEvent({
      type: 'click', target: { closest: (selector: string) => (selector === `a[href="${href}"]` ? {} : null) }, preventDefault: () => { followed = false; },
    } as unknown as Event);
    return followed;
  };
  return { join, status, panel, follow, main, toggles: () => toggles };
}

test('a readable page keeps the card behind the button, once it is known that nobody is signed in', () => {
  const page = setup();
  assert.equal(page.join.hidden, true, 'the saved sign-in is still being tried');
  assert.equal(page.panel.open, false);
  page.panel.session(null);
  assert.equal(page.join.hidden, false);
  assert.equal(page.join.textContent, 'Sign in');
  assert.equal(page.panel.open, false);
  page.join.dispatchEvent({ type: 'click' } as unknown as Event);
  assert.equal(page.panel.open, true);
  assert.equal(page.join.getAttribute('aria-expanded'), 'true');
  page.panel.session(member);
  assert.equal(page.join.hidden, true);
  assert.equal(page.panel.open, false);
});

test('a page that needs an account starts with the card, and its button is for guests', () => {
  const page = setup({ startsOpen: true });
  assert.equal(page.panel.open, true);
  page.panel.session(null);
  assert.equal(page.join.hidden, true);
  assert.equal(page.panel.open, true);
  page.panel.session(guest);
  assert.equal(page.join.hidden, false);
  assert.equal(page.join.textContent, 'Register');
  assert.equal(page.panel.open, false);
  page.panel.accountNeeded();
  assert.equal(page.panel.open, true);
});

test('a sign-in link opens a card that is closed, and any other link is left alone', () => {
  const page = setup();
  page.panel.session(null);
  assert.equal(page.follow('/teams'), true);
  assert.equal(page.panel.open, false);
  assert.equal(page.follow('#auth'), false);
  assert.equal(page.panel.open, true);
  assert.equal(page.toggles(), 1);
  assert.equal(page.follow('#auth'), true, 'an open card is a plain jump away');
  page.panel.dispose();
  assert.equal(page.main.listeners['click']?.length ?? 0, 0);
});

test('something that needs an account opens a closed card, for a visitor as for a guest', () => {
  for (const who of [null, guest]) {
    const page = setup();
    page.panel.session(who);
    assert.equal(page.panel.open, false);
    page.panel.accountNeeded();
    assert.equal(page.panel.open, true);
    page.panel.accountNeeded();
    assert.equal(page.toggles(), 1, 'an open card stays open');
  }
});

test('a page without the card offers no way to it', () => {
  const page = setup({ hasCard: false, startsOpen: true });
  page.panel.session(null);
  assert.equal(page.join.hidden, true);
  assert.equal(page.panel.open, false);
});
