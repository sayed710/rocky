import { dateLocale } from '../i18n/metadata.js';
import type { I18nManager } from '../i18n/manager.js';
import { ImportError } from './game-import.js';
import { el } from './dom.js';
import type { BroadcastEvent, BroadcastPlayer } from './broadcast-api.js';

/** The two languages of the broadcast pages, following the one chosen now. */
export function broadcastWords(doc: Document, i18n: I18nManager) {
  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const date = (at: number, options: Intl.DateTimeFormatOptions): string => new Date(at).toLocaleString(ar() ? dateLocale('ar') : 'en-GB', options);
  return {
    t,
    /** Names of rounds come in English; the usual ones are said in Arabic. */
    round: (name: string): string => (ar() ? name.replace(/^Round (\d+)$/i, 'الجولة $1').replace(/^Final(s)?$/i, 'النهائي').replace(/^Semi-?finals?$/i, 'نصف النهائي').replace(/^Quarter-?finals?$/i, 'ربع النهائي') : name),
    day: (at: number): string => date(at, { weekday: 'long', day: 'numeric', month: 'long' }),
    hour: (at: number): string => date(at, { hour: 'numeric', minute: '2-digit' }),
    about: ({ place, pace, format }: BroadcastEvent): HTMLElement[] =>
      [place, format, pace].filter(Boolean).map((fact) => el(doc, 'bdi', {}, fact)),
    player: ({ name, title, rating, country }: BroadcastPlayer): HTMLElement[] => [
      el(doc, 'bdi', {}, ...(title ? [el(doc, 'b', { class: 'cast-title' }, title), ' '] : []), name),
      ...(rating === null ? [] : [el(doc, 'span', { class: 'watch-rating' }, String(rating))]),
      ...(country ? [el(doc, 'span', { class: 'cast-country' }, country)] : []),
    ],
    /** A name that fits on a small board: "Carlsen, Magnus" becomes "Carlsen M.". */
    short: ({ name, title, rating }: BroadcastPlayer): HTMLElement[] => [
      el(doc, 'bdi', { title: name }, ...(title ? [el(doc, 'b', { class: 'cast-title' }, title), ' '] : []), name.replace(/^(.+?), *(\S).*$/u, '$1 $2.')),
      ...(rating === null ? [] : [el(doc, 'span', { class: 'watch-rating' }, String(rating))]),
    ],
    trouble: (error: unknown): string => {
      const reason = error instanceof ImportError ? error.reason : 'offline';
      return reason === 'missing' ? t('This broadcast is not there any more.', 'هذا البث لم يعد موجودًا.')
        : reason === 'busy' ? t('Many requests at once. This page goes on by itself in a minute.', 'طلبات كثيرة في وقت واحد. ستكمل الصفحة وحدها بعد دقيقة.')
        : t('The broadcast did not answer. Check your connection.', 'لم يستجب البث. تأكّد من اتصالك.');
    },
    credit: (): HTMLElement => el(doc, 'p', { class: 'cast-credit' }, t('Moves relayed by ', 'النقلات منقولة عن '),
      el(doc, 'a', { href: 'https://lichess.org/broadcast', target: '_blank', rel: 'noopener noreferrer' }, t('Lichess', 'Lichess'))),
  };
}
export type BroadcastWords = ReturnType<typeof broadcastWords>;
