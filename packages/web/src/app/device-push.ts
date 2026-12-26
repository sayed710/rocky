/** The notifications of this browser itself: they arrive while the page is closed (ADR-0185). */
import type { GambitClient } from '../api/client.js';

export type DevicePush = 'on' | 'off' | 'blocked' | 'install' | 'none';

const base64url = (bytes: ArrayBuffer | null): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes ?? new ArrayBuffer(0)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** One after another: a sign-out that is still unsubscribing must not end what the next sign-in just agreed on. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const next = last.then(change, change);
  last = next;
  return next;
}

async function worker(win: Window): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in win.navigator) || !('PushManager' in win) || !('Notification' in win)) return null;
  return await win.navigator.serviceWorker.getRegistration() ?? null;
}

/** `install`: an iPhone only offers notifications to a site on its home screen. */
async function look(win: Window): Promise<DevicePush> {
  const registration = await worker(win);
  if (!registration) return (win.navigator as { standalone?: boolean }).standalone === false ? 'install' : 'none';
  if (Notification.permission === 'denied') return 'blocked';
  return await registration.pushManager.getSubscription() ? 'on' : 'off';
}

export const devicePush = (win: Window): Promise<DevicePush> => inTurn(() => look(win));

/** Ask for permission if need be, and tell the server where to reach this browser. */
export const startDevicePush = (win: Window, client: GambitClient, pushKey: string, locale: string): Promise<DevicePush> => inTurn(async () => {
  const registration = await worker(win);
  if (!registration || await Notification.requestPermission() !== 'granted') return look(win);
  let browser = await registration.pushManager.getSubscription();
  // The server has new keys, and what was agreed under the old ones no longer arrives.
  if (browser && base64url(browser.options.applicationServerKey) !== pushKey) {
    await browser.unsubscribe();
    browser = null;
  }
  browser ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushKey });
  await client.notifications.subscribe({
    endpoint: browser.endpoint, p256dh: base64url(browser.getKey('p256dh')), auth: base64url(browser.getKey('auth')), locale,
  });
  return 'on';
});

/** The push service tells our server at the next notification, so there is nothing else to undo. */
export const stopDevicePush = (win: Window): Promise<void> => inTurn(async () => {
  const registration = await worker(win);
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
});
