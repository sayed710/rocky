import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createI18n } from '../src/i18n/manager.js';
import { titleRoute } from '../src/app/route-title.js';

test('a page is titled by what it shows, in the language shown', () => {
  const doc = { title: 'Morphy Chess' } as Document;
  const i18n = createI18n();
  const off = titleRoute(doc, i18n, { name: 'tournaments' });
  assert.equal(doc.title, 'Tournaments · Morphy Chess');
  i18n.setLocale('ar');
  assert.equal(doc.title, 'البطولات · Morphy Chess');
  off();
  titleRoute(doc, i18n, { name: 'profile', handle: 'nora' })();
  assert.equal(doc.title, 'nora · Morphy Chess');
  titleRoute(doc, i18n, { name: 'public-document', document: 'about' });
  assert.equal(doc.title, 'nora · Morphy Chess', 'documents title themselves');
});
