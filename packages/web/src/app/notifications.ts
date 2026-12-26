import type { GambitClient } from '../api/client.js';
import type { NotificationItem, NotificationList } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { dateLocale } from '../i18n/metadata.js';
import { devicePush, startDevicePush, stopDevicePush, type DevicePush } from './device-push.js';
import { el } from './dom.js';

export interface NotificationsOptions {
  readonly doc: Document;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
}

const POLL_MS = 30_000;
const MOST_SHOWN = 9;
const UNITS = [['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000]] as const;
const ICONS: Readonly<Record<NotificationItem['kind'], string>> = {
  turn: '♟', hurry: '◷', started: '♞', ended: '⚑', challenge: '⚔', message: '✉', follow: '☺',
};

/** "5 minutes ago", or null for something of this minute. */
export function timeAgo(at: string, locale: string, now = Date.now()): string | null {
  const passed = now - Date.parse(at);
  const unit = UNITS.find(([, ms]) => passed >= ms);
  return unit ? new Intl.RelativeTimeFormat(dateLocale(locale)).format(-Math.floor(passed / unit[1]), unit[0]) : null;
}

/** This browser was told to the server since the page was loaded, as this. */
let told = '';

/** The bell in the header. It asks now and then while the page is looked at, and at once when the reader comes back. */
export function mountNotifications({ doc, client, i18n }: NotificationsOptions) {
  const win = doc.defaultView;
  const button = doc.getElementById('open-bell'), panel = doc.getElementById('bell-panel');
  if (!win || !button || !panel) return { session(_userId: string | null): void {}, dispose(): void {} };

  let userId: string | null = null;
  let list: NotificationList | null = null;
  let failed = false;
  let device: DevicePush = 'none';
  let changing = false;
  let refused = false;
  let timer: number | undefined;
  let asked = 0;
  let disposed = false;

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const looking = (): boolean => doc.visibilityState === 'visible';
  /** What the open page is about needs no telling. */
  const inView = ({ url }: NotificationItem): boolean => url !== '/' && url === win.location.pathname && looking();

  async function refresh(): Promise<void> {
    win!.clearTimeout(timer);
    if (disposed || !userId) return;
    const mine = ++asked;
    if (looking()) {
      try {
        const answer = await client.notifications.list(i18n.locale);
        if (mine !== asked || disposed) return;
        list = answer;
        failed = false;
        const seen = new Set(answer.items.filter((item) => !item.read && inView(item)).map((item) => item.subject));
        for (const subject of seen) markRead(subject);
        void keepDevice();
      } catch {
        if (mine !== asked || disposed) return;
        failed = true;
      }
      draw();
    }
    timer = win!.setTimeout(() => void refresh(), POLL_MS);
  }

  /** The keys, the language or the account may have changed since this browser subscribed. */
  async function keepDevice(): Promise<void> {
    const who = userId;
    const key = `${who} ${i18n.locale} ${list!.pushKey}`;
    if (told === key || changing) return;
    told = key;
    try {
      device = await devicePush(win!);
      // On a first visit the service worker is still on its way.
      if (device === 'none') told = '';
      if (device === 'on' && list && userId === who) device = await startDevicePush(win!, client, list.pushKey, i18n.locale);
    } catch {
      told = '';
    }
    if (!disposed) draw();
  }

  function markRead(subject?: string): void {
    if (!list) return;
    list = { ...list, items: list.items.map((item) => (subject === undefined || item.subject === subject ? { ...item, read: true } : item)) };
    client.notifications.read(subject).catch(() => { /* It shows as unread again at the next look. */ });
  }

  async function switchDevice(on: boolean): Promise<void> {
    if (!list || changing) return;
    changing = true;
    refused = false;
    try {
      if (on) device = await startDevicePush(win!, client, list.pushKey, i18n.locale);
      else {
        await stopDevicePush(win!);
        device = 'off';
      }
    } catch {
      refused = true;
      device = await devicePush(win!).catch((): DevicePush => 'none');
    }
    changing = false;
    if (!disposed) draw();
  }

  function row(item: NotificationItem): HTMLElement {
    const link = el(doc, 'a', { id: `bell-${item.id}`, href: item.url, 'data-route': 'notification', class: item.read ? 'bell-item' : 'bell-item is-new' },
      el(doc, 'span', { class: 'bell-icon', 'aria-hidden': 'true' }, ICONS[item.kind]),
      el(doc, 'span', { class: 'bell-words' },
        el(doc, 'strong', {}, item.title), ...(item.read ? [] : [el(doc, 'span', { class: 'sr-only' }, t(' (new)', ' (جديد)'))]),
        el(doc, 'span', {}, item.body)),
      el(doc, 'time', { datetime: item.at }, timeAgo(item.at, i18n.locale) ?? t('now', 'الآن')));
    link.addEventListener('click', () => { markRead(item.subject); panel!.hidePopover(); draw(); });
    return el(doc, 'li', {}, link);
  }

  function deviceRow(): (Node | string)[] {
    if (device === 'none') return [];
    if (device === 'install') return [el(doc, 'p', {}, t('To be told on this phone, share this page and choose “Add to Home Screen”.', 'لتصلك على هذا الهاتف، شارك الصفحة واختر «إضافة إلى الشاشة الرئيسية».'))];
    const input = el(doc, 'input', { type: 'checkbox', id: 'bell-device' });
    input.checked = device === 'on';
    input.disabled = device === 'blocked';
    input.addEventListener('change', () => void switchDevice(input.checked));
    const note = device === 'blocked' ? t('This browser blocks notifications from Morphy. Allow them in its site settings.', 'هذا المتصفح يمنع إشعارات مورفي. اسمح بها من إعدادات الموقع فيه.')
      : refused ? t('This browser could not turn them on.', 'لم يتمكن هذا المتصفح من تشغيلها.') : t('Even when Morphy is closed.', 'حتى لو كان مورفي مغلقًا.');
    return [el(doc, 'label', {}, input, el(doc, 'span', {}, el(doc, 'strong', {}, t('Notify me on this device', 'أشعرني على هذا الجهاز')), el(doc, 'span', { role: 'status' }, note)))];
  }

  function draw(): void {
    button!.hidden = !userId;
    if (!userId && panel!.matches(':popover-open')) panel!.hidePopover();
    const fresh = list?.items.filter((item) => !item.read).length ?? 0;
    button!.setAttribute('aria-label', fresh ? t(`Notifications, ${fresh} new`, `الإشعارات، الجديد ${fresh}`) : t('Notifications', 'الإشعارات'));
    button!.dataset['count'] = fresh > MOST_SHOWN ? `${MOST_SHOWN}+` : fresh ? String(fresh) : '';
    if (!panel!.matches(':popover-open')) return;

    const focused = doc.activeElement?.id;
    const all = el(doc, 'button', { type: 'button', class: 'button', id: 'bell-read' }, t('Mark all read', 'تعليم الكل مقروءًا'));
    all.disabled = fresh === 0;
    all.addEventListener('click', () => { markRead(); draw(); panel!.focus(); });
    const items = list?.items ?? [];
    const empty = failed && !list ? t('Notifications could not be loaded.', 'تعذّر تحميل الإشعارات.') : !list ? t('Loading…', 'جارٍ التحميل…')
      : t('Nothing yet. Your turn in daily games, challenges, messages and new followers show up here.', 'لا شيء بعد. ستجد هنا دورك في المباريات اليومية، والتحديات، والرسائل، والمتابعين الجدد.');
    const scrolled = panel!.querySelector('ul')?.scrollTop ?? 0;
    panel!.replaceChildren(
      el(doc, 'div', { class: 'bell-head' }, el(doc, 'h2', { id: 'bell-heading' }, t('Notifications', 'الإشعارات')), all),
      items.length ? el(doc, 'ul', {}, ...items.map(row)) : el(doc, 'p', { class: 'bell-empty' }, empty),
      el(doc, 'div', { class: 'bell-device' }, ...deviceRow()));
    panel!.querySelector('ul')?.scrollTo(0, scrolled);
    if (focused?.startsWith('bell-')) doc.getElementById(focused)?.focus({ preventScroll: true });
  }

  function place(): void {
    const { bottom, left, right } = button!.getBoundingClientRect();
    const start = ar() ? left : right - panel!.offsetWidth;
    panel!.style.top = `${bottom + 6}px`;
    panel!.style.left = `${Math.max(8, Math.min(start, doc.documentElement.clientWidth - panel!.offsetWidth - 8))}px`;
    panel!.style.maxHeight = `${win!.innerHeight - bottom - 14}px`;
  }
  const opened = (): void => {
    if (!panel.matches(':popover-open')) return;
    draw();
    place();
    void refresh();
  };
  const back = (): void => { if (looking()) void refresh(); };
  panel.addEventListener('toggle', opened);
  doc.addEventListener('visibilitychange', back);
  win.addEventListener('resize', place);
  const offLocale = i18n.onLocaleChange(() => { draw(); void refresh(); });
  draw();

  return {
    session(next: string | null): void {
      if (next === userId) return;
      // However the account went, the next person at this browser must not read what is meant for it.
      if (userId) {
        told = '';
        device = 'off';
        void stopDevicePush(win).catch(() => {});
      }
      userId = next;
      list = null;
      asked++;
      draw();
      void refresh();
    },
    dispose(): void {
      disposed = true;
      win.clearTimeout(timer);
      panel.removeEventListener('toggle', opened);
      doc.removeEventListener('visibilitychange', back);
      win.removeEventListener('resize', place);
      offLocale();
    },
  };
}
