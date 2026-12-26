import type { Notification } from '@chess-platform/persistence';

/** The words of one entry, written here once for the bell in the page and for a device. */
export interface PushText {
  readonly title: string;
  readonly body: string;
  /** Where a tap leads. */
  readonly url: string;
  readonly tag: string;
  readonly lang: 'en' | 'ar';
  readonly dir: 'ltr' | 'rtl';
}

const OUTCOME = {
  en: { won: 'You won', lost: 'You lost', drawn: 'It is a draw', aborted: 'It was called off' },
  ar: { won: 'فزت بها', lost: 'خسرتها', drawn: 'انتهت بالتعادل', aborted: 'أُلغيت' },
} as const;

export function pushText(entry: Notification, actor: string | null, locale: string): PushText {
  const lang = locale === 'ar' ? 'ar' : 'en';
  const who = actor ?? (lang === 'ar' ? 'خصمك' : 'Your opponent');
  const outcome = OUTCOME[lang][(entry.detail ?? 'drawn') as keyof typeof OUTCOME.en];
  const text: Record<Notification['kind'], readonly [string, string]> = lang === 'ar' ? {
    turn: ['دورك الآن', entry.detail ? `لعب ${who} النقلة ${entry.detail}` : `مباراتك مع ${who} بدأت، والنقلة الأولى لك`],
    hurry: ['وقتك يوشك على النفاد', `بقي أقل من 3 ساعات لتلعب أمام ${who}`],
    started: ['بدأت مباراة جديدة', `مباراتك اليومية مع ${who}`],
    ended: ['انتهت المباراة', `${outcome} أمام ${who}`],
    challenge: ['تحدٍّ جديد', `${who} يدعوك إلى مباراة`],
    message: ['رسالة جديدة', `من ${who}`],
    follow: ['متابع جديد', `${who} يتابعك الآن`],
  } : {
    turn: ['Your move', entry.detail ? `${who} played ${entry.detail}` : `Your game with ${who} has started, and you move first`],
    hurry: ['Your time is running out', `Less than 3 hours left to move against ${who}`],
    started: ['A new game has started', `Your daily game with ${who}`],
    ended: ['Game over', `${outcome} against ${who}`],
    challenge: ['New challenge', `${who} wants to play you`],
    message: ['New message', `From ${who}`],
    follow: ['New follower', `${who} is following you`],
  };
  const [title, body] = text[entry.kind];
  return { title, body, url: linkOf(entry, actor), tag: entry.subject, lang, dir: lang === 'ar' ? 'rtl' : 'ltr' };
}

function linkOf({ kind, subject }: Notification, actor: string | null): string {
  if (kind === 'challenge') return '/';
  if (kind === 'message') return `/messages/${subject}`;
  if (kind === 'follow') return actor ? `/profile/${encodeURIComponent(actor)}` : '/';
  return `/game/${subject}`;
}
