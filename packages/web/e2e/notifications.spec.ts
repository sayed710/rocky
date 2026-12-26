/** The bell in the header and the switch for this device, against a mocked API. */
import { expect, test, type Page } from '@playwright/test';

const GAME = '01930000-0000-7000-8000-000000000001', TALK = '01930000-0000-7000-8000-000000000002', RANA = '01930000-0000-7000-8000-000000000003';
const KEY = 'BPushKey';
type Item = { kind: string; subject: string; title: string; body: string; url: string; at: string; read: boolean };
const item = (kind: string, subject: string, url: string, title: string, body: string, read = false): Item =>
  ({ kind, subject, url, title, body, read, at: new Date(Date.now() - 5 * 60_000).toISOString() });
const news = (): Item[] => [
  item('turn', GAME, `/game/${GAME}`, 'Your move', 'Rana played Nf3'),
  item('message', TALK, `/messages/${TALK}`, 'New message', 'From Rana'),
  item('follow', RANA, '/profile/Rana', 'New follower', 'Rana is following you', true),
];

/** Keeps the entries as the server would, and what was sent to it. */
async function start(page: Page, items = news(), { locale = 'en', signedIn = true } = {}): Promise<{ path: string; body: unknown }[]> {
  const sent: { path: string; body: unknown }[] = [];
  await page.route('**/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url()), post = route.request().method() === 'POST';
    if (pathname === '/v1/auth/refresh' && signedIn) {
      await route.fulfill({ json: {
        user: { id: 'me', handle: 'me', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
        tokens: { accessToken: 'token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
      } });
      return;
    }
    if (pathname === '/v1/me/notifications') {
      await route.fulfill({ json: { items: items.map((entry, i) => ({ id: String(i), ...entry })), pushKey: KEY } });
      return;
    }
    if (post && pathname.startsWith('/v1/me/')) {
      const body = route.request().postDataJSON() as { subject?: string };
      sent.push({ path: pathname, body });
      if (pathname.endsWith('/read')) for (const entry of items) if (!body.subject || body.subject === entry.subject) entry.read = true;
      await route.fulfill({ status: 204 });
      return;
    }
    await route.fulfill({ json: {} });
  });
  await page.addInitScript(([chosen, session]) => {
    localStorage.setItem('rookzen_locale_v1', chosen as string);
    if (session) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'me', handle: 'me' }));
  }, [locale, signedIn] as const);
  return sent;
}
/** A browser whose push service always agrees. Headless ones have none. */
async function withPush(page: Page, permission: NotificationPermission = 'granted'): Promise<void> {
  await page.addInitScript((granted) => {
    const bytes = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0)).buffer;
    let key = sessionStorage.getItem('push');
    const browser = () => (key === null ? null : {
      endpoint: 'https://fcm.googleapis.com/fcm/send/me', options: { applicationServerKey: bytes(key) },
      getKey: (name: string) => bytes(name === 'auth' ? 'YXV0aA==' : 'a2V5'),
      unsubscribe: async () => { key = null; sessionStorage.removeItem('push'); return true; },
    });
    const pushManager = {
      getSubscription: async () => browser(),
      subscribe: async (options: { applicationServerKey: string }) => { key = options.applicationServerKey; sessionStorage.setItem('push', key); return browser(); },
    };
    Object.defineProperty(navigator, 'serviceWorker', { value: { getRegistration: async () => ({ pushManager }), register: async () => ({}) } });
    Object.defineProperty(window, 'PushManager', { value: class {} });
    Object.defineProperty(window, 'Notification', { value: { permission: granted, requestPermission: async () => granted } });
  }, permission);
}
const bell = (page: Page) => page.locator('#open-bell');
const panel = (page: Page) => page.locator('#bell-panel');

test('the bell counts what is new, and an entry leads to its page', async ({ page }) => {
  const sent = await start(page);
  await page.goto('/leaderboard');
  await expect(bell(page)).toHaveAccessibleName('Notifications, 2 new');
  await expect(bell(page)).toHaveAttribute('data-count', '2');
  await bell(page).click();
  await expect(panel(page).getByRole('link')).toHaveCount(3);
  await expect(panel(page).getByRole('link').first()).toContainText('Rana played Nf3');
  await expect(panel(page).getByRole('link').first()).toContainText('5 minutes ago');
  await expect(panel(page).getByRole('link', { name: 'New follower' })).not.toContainText('(new)');

  await panel(page).getByRole('link', { name: 'New message' }).click();
  await expect(page).toHaveURL(new RegExp(`/messages/${TALK}$`));
  await expect(panel(page)).toBeHidden();
  await expect(bell(page)).toHaveAccessibleName('Notifications, 1 new');
  expect(sent).toContainEqual({ path: '/v1/me/notifications/read', body: { subject: TALK } });

  await bell(page).click();
  await panel(page).getByRole('button', { name: 'Mark all read' }).click();
  await expect(bell(page)).toHaveAccessibleName('Notifications');
  await expect(panel(page).getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect(bell(page)).toBeFocused();
});

test('what the open page is about is read without asking', async ({ page }) => {
  const sent = await start(page);
  await page.goto(`/messages/${TALK}`);
  await expect(bell(page)).toHaveAccessibleName('Notifications, 1 new');
  expect(sent).toEqual([{ path: '/v1/me/notifications/read', body: { subject: TALK } }]);
});

test('this device is told when it is asked for, and not after signing out', async ({ page }) => {
  await withPush(page);
  const sent = await start(page);
  await page.goto('/leaderboard');
  await bell(page).click();
  const device = page.getByRole('checkbox', { name: 'Notify me on this device' });
  await expect(device).not.toBeChecked();
  await device.click();
  await expect(device).toBeChecked();
  await expect(device).toBeFocused();
  const told = { path: '/v1/me/push', body: { endpoint: 'https://fcm.googleapis.com/fcm/send/me', p256dh: 'a2V5', auth: 'YXV0aA', locale: 'en' } };
  expect(sent).toEqual([told]);

  // The language it is told in follows the page.
  await page.keyboard.press('Escape');
  await page.locator('#open-settings').click();
  await page.locator('#locale-select').selectOption('ar');
  await expect.poll(() => sent.at(-1)).toEqual({ ...told, body: { ...told.body, locale: 'ar' } });
  await page.keyboard.press('Escape');

  await page.locator('#auth-logout').click();
  await expect(bell(page)).toBeHidden();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('push'))).toBeNull();
});

test('an agreement under an older key is made again', async ({ page }) => {
  await page.addInitScript(() => { if (!sessionStorage.getItem('push')) sessionStorage.setItem('push', 'BOldKeyy'); });
  await withPush(page);
  const sent = await start(page);
  await page.goto('/leaderboard');
  await expect.poll(() => sent.length).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem('push'))).toBe(KEY);
  await page.locator('nav a[data-route=tournaments]').click();
  await expect(bell(page)).toHaveAttribute('data-count', '2');
  expect(sent.length).toBe(1);
});

test('the switch appears once the service worker of a first visit is there', async ({ page }) => {
  await withPush(page);
  await page.addInitScript(() => {
    const { getRegistration } = navigator.serviceWorker;
    let asked = 0;
    navigator.serviceWorker.getRegistration = async () => (asked++ ? getRegistration.call(navigator.serviceWorker) : undefined);
  });
  await start(page);
  await page.goto('/leaderboard');
  await expect(bell(page)).toHaveAttribute('data-count', '2');
  await bell(page).click();
  await expect(page.getByRole('checkbox', { name: 'Notify me on this device' })).toBeVisible();
});

test('a browser that blocks notifications says where to allow them', async ({ page }) => {
  await withPush(page, 'denied');
  await start(page);
  await page.goto('/leaderboard');
  await bell(page).click();
  await expect(page.getByRole('checkbox', { name: 'Notify me on this device' })).toBeDisabled();
  await expect(panel(page)).toContainText('Allow them in its site settings');
});

test('the panel fits a phone in Arabic, also with nothing in it', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await start(page, [], { locale: 'ar' });
  await page.goto('/leaderboard');
  await expect(bell(page)).toHaveAccessibleName('الإشعارات');
  await bell(page).click();
  await expect(panel(page)).toContainText('لا شيء بعد');
  const box = (await panel(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test('without a player there is no bell', async ({ page }) => {
  await start(page, news(), { signedIn: false });
  await page.goto('/leaderboard');
  await expect(page.locator('#auth-status')).toContainText('Not signed in');
  await expect(bell(page)).toBeHidden();
});
