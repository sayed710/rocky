import { dateLocale } from '../i18n/metadata.js';
import type { I18nManager } from '../i18n/manager.js';
import type { BroadcastEvent, BroadcastPlayer } from '../api/models.js';
import { statusOf } from './broadcast-api.js';
import { el } from './dom.js';

/** The two languages of the broadcast pages, following the one chosen now. */
export function broadcastWords(doc: Document, i18n: I18nManager) {
  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const called = (name: string, title: string, shown = name): HTMLElement => el(doc, 'bdi', { title: name }, ...(title ? [el(doc, 'b', { class: 'cast-title' }, title), ' '] : []), shown);
  const country = (code: string): string => {
    try { return new Intl.DisplayNames([ar() ? 'ar' : 'en'], { type: 'region' }).of(code) ?? ''; } catch { return ''; }
  };
  return {
    t,
    round: (number: number): string => t(`Round ${number}`, `الجولة ${number}`),
    day: (at: number): string => new Date(at).toLocaleDateString(ar() ? dateLocale('ar') : 'en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', ...(new Date(at).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    }),
    country,
    about: ({ place, country: code, pace }: BroadcastEvent): HTMLElement[] =>
      [place, code && country(code), pace].filter(Boolean).map((fact) => el(doc, 'bdi', {}, fact)),
    player: ({ name, title, country: from }: BroadcastPlayer): HTMLElement[] => [
      called(name, title), ...(from ? [el(doc, 'span', { class: 'cast-country' }, from)] : []),
    ],
    /** A name that fits on a small board: "Carlsen, Magnus" becomes "Carlsen M.". */
    short: ({ name, title }: BroadcastPlayer): HTMLElement[] => [called(name, title, name.replace(/^(.+?), *(\S).*$/u, '$1 $2.'))],
    trouble: (error: unknown): string => {
      const status = statusOf(error);
      return status === 404 ? t('This tournament is not on any board we can read.', 'هذه البطولة ليست على أي رقعة نستطيع قراءتها.')
        : status === 429 ? t('Many requests at once. This page goes on by itself in a minute.', 'طلبات كثيرة في وقت واحد. ستكمل الصفحة وحدها بعد دقيقة.')
        : status === 503 ? t('The boards of the tournament do not answer now. This page tries again by itself.', 'رقع البطولة لا تستجيب الآن. ستحاول الصفحة وحدها مرة أخرى.')
        : t('No answer. Check your connection.', 'لا توجد استجابة. تأكّد من اتصالك.');
    },
  };
}
export type BroadcastWords = ReturnType<typeof broadcastWords>;
