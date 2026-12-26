import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { timeAgo } from '../src/app/notifications.js';

type Handler = (event: object) => void;
/** The service worker, in a browser with these pages open. */
function worker(open: readonly string[] = []) {
  const handlers = new Map<string, Handler>(), shown: unknown[][] = [], did: string[] = [];
  const self = {
    location: { origin: 'https://morphy.example' },
    addEventListener: (name: string, handler: Handler) => handlers.set(name, handler),
    registration: { showNotification: async (...said: unknown[]) => { shown.push(said); } },
    clients: {
      matchAll: async () => open.map((url) => ({ url, focus: async () => { did.push(`focus ${url}`); } })),
      openWindow: async (url: string) => { did.push(`open ${url}`); },
    },
  };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8'), { self, URL });
  const fire = async (name: string, event: object): Promise<void> => {
    let done: Promise<unknown> | undefined;
    handlers.get(name)!({ ...event, waitUntil: (work: Promise<unknown>) => { done = work; } });
    await done;
  };
  return { fire, shown, did };
}

test('a push message is shown with the words, the language and the page the server chose', async () => {
  const { fire, shown } = worker();
  await fire('push', { data: { json: () => ({ title: 'دورك الآن', body: 'لعب Rana النقلة Nf3', url: '/game/1', tag: '1', lang: 'ar', dir: 'rtl' }) } });
  const [title, options] = shown[0] as [string, { body: string; tag: string; dir: string; data: { url: string } }];
  assert.deepEqual([title, options.body, options.tag, options.dir, options.data.url], ['دورك الآن', 'لعب Rana النقلة Nf3', '1', 'rtl', '/game/1']);
  await fire('push', { data: null });
  assert.equal(shown.length, 1);
});

test('tapping it brings its own page forward and never replaces another one', async () => {
  const tap = async (url: string, open: readonly string[]): Promise<string[]> => {
    const { fire, did } = worker(open);
    await fire('notificationclick', { notification: { close: () => {}, data: { url } } });
    return did;
  };
  assert.deepEqual(await tap('/game/1', ['https://morphy.example/game/2', 'https://morphy.example/game/1']), ['focus https://morphy.example/game/1']);
  assert.deepEqual(await tap('/game/1', ['https://morphy.example/game/2']), ['open https://morphy.example/game/1']);
  assert.deepEqual(await tap('https://evil.example/', []), []);
});

test('the age of an entry is told in the largest unit that fits', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const ago = (ms: number, locale = 'en') => timeAgo(new Date(now - ms).toISOString(), locale, now);
  assert.deepEqual([ago(20_000), ago(5 * 60_000), ago(90 * 60_000), ago(50 * 3_600_000)], [null, '5 minutes ago', '1 hour ago', '2 days ago']);
  assert.match(ago(5 * 60_000, 'ar')!, /5/);
});
