/** The rating pools on a profile, and what is behind the number of the one that is open (ADR-0186). */
import type { GambitClient } from '../api/client.js';
import type { RatingStats, RatingView, UserProfile } from '../api/models.js';
import { applyLtrIsolation } from '../i18n/bidi.js';
import type { I18nManager } from '../i18n/manager.js';
import { dateLocale } from '../i18n/metadata.js';
import { el } from './dom.js';
import { ratingGraph, type RatingPoint as Point } from './rating-graph.js';
import { renderEmpty } from './render-helpers.js';
import { getSpeedLabel, getVariantLabel } from './variant-labels.js';

const DAY = 86_400_000;
/** 0 is everything. */
const RANGES = [30, 90, 365, 0] as const;
const ENDINGS: Readonly<Record<string, readonly [string, string]>> = {
  checkmate: ['Checkmate', 'كش مات'], resignation: ['Resignation', 'استسلام'], timeout: ['Time', 'انتهاء الوقت'],
  variant: ['Variant rule', 'قاعدة النوع'], no_show: ['No-show', 'عدم الحضور'],
};

/** The points of the last `days`, led by the rating that the player had when they began. */
export function pointsWithin(points: readonly Point[], days: number, now: number): readonly Point[] {
  const from = now - days * DAY;
  const first = points.findIndex((point) => Date.parse(point.at) >= from);
  if (days === 0 || first === 0) return points;
  const before = points.at(first === -1 ? -1 : first - 1)!;
  return [{ at: new Date(from).toISOString(), rating: before.rating }, ...(first === -1 ? [] : points.slice(first))];
}

/** The periods that would hide something: not one that began before the first rated game. */
export const usefulRanges = (points: readonly Point[], now: number): number[] =>
  RANGES.filter((days) => days === 0 || Date.parse(points[0]!.at) < now - days * DAY);

export function mountRatings({ doc, host, client, i18n }: { doc: Document; host: HTMLElement; client: GambitClient; i18n: I18nManager }) {
  const detail = doc.getElementById('rating-stats');
  let profile: UserProfile | null = null;
  let open: RatingView | null = null;
  let stats: RatingStats | null = null;
  let failed = false;
  let range = 0;
  let asked = 0;

  const t = (en: string, arabic: string): string => (i18n.locale === 'ar' ? arabic : en);
  const poolName = ({ variant, speed }: RatingView): string => `${getVariantLabel(variant, i18n)} · ${getSpeedLabel(speed, i18n)}`;
  const day = (at: string | number): string => new Date(at).toLocaleDateString(dateLocale(i18n.locale), { day: 'numeric', month: 'short', year: 'numeric' });
  const whole = (value: number): string => String(Math.round(value));

  async function show(pool: RatingView | null): Promise<void> {
    open = pool;
    stats = null;
    failed = false;
    const mine = ++asked;
    draw();
    if (!pool || !profile || !detail) return;
    try {
      const answer = await client.users.ratingStats(profile.user.handle, pool.variant, pool.speed);
      if (mine !== asked) return;
      stats = answer;
      // Start with the shortest range that has something to show.
      range = usefulRanges(answer.points, Date.now()).find((days) => days === 0 || pointsWithin(answer.points, days, Date.now()).length > 5) ?? 0;
    } catch {
      if (mine !== asked) return;
      failed = true;
    }
    draw();
  }

  function ranges(all: readonly Point[]): HTMLElement | string {
    const useful = usefulRanges(all, Date.now());
    if (useful.length < 2) return '';
    const names: Record<number, string> = { 30: t('1 month', 'شهر'), 90: t('3 months', '3 أشهر'), 365: t('1 year', 'سنة'), 0: t('All', 'الكل') };
    return el(doc, 'div', { class: 'rt-ranges', role: 'group', 'aria-label': t('Period', 'المدة') }, ...useful.map((days) => {
      const button = el(doc, 'button', { type: 'button', 'aria-pressed': String(days === range), id: `rt-range-${days}` }, names[days]!);
      button.addEventListener('click', () => { range = days; draw(); });
      return button;
    }));
  }

  function record(name: string, { wins, draws, losses }: RatingStats['white']): HTMLElement | string {
    const total = wins + draws + losses;
    if (total === 0) return '';
    const part = (kind: string, count: number): HTMLElement[] => (count ? [el(doc, 'i', { class: `rt-${kind}`, style: `flex-grow:${count}` })] : []);
    const words = [
      `${t('Won', 'فوز')} ${wins}`, `${t('Drawn', 'تعادل')} ${draws}`, `${t('Lost', 'خسارة')} ${losses}`,
    ];
    return el(doc, 'div', { class: 'rt-record' },
      el(doc, 'div', { class: 'rt-record-head' }, el(doc, 'strong', {}, name), el(doc, 'span', {}, `${t('Score', 'النتيجة')} ${Math.round((wins + draws / 2) / total * 100)}%`)),
      el(doc, 'div', { class: 'rt-bar', 'aria-hidden': 'true' }, ...part('win', wins), ...part('draw', draws), ...part('loss', losses)),
      el(doc, 'div', { class: 'rt-counts' }, ...words.map((word, i) => el(doc, 'span', { class: ['rt-win', 'rt-draw', 'rt-loss'][i]! }, word))));
  }

  function endings(title: string, counts: Readonly<Record<string, number>>): HTMLElement | string {
    const list = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (list.length === 0) return '';
    const total = list.reduce((sum, [, count]) => sum + count, 0);
    return el(doc, 'div', {}, el(doc, 'h4', {}, title), el(doc, 'ul', { class: 'rt-endings' }, ...list.map(([how, count]) =>
      el(doc, 'li', {}, el(doc, 'span', {}, t(...(ENDINGS[how] ?? ['Other', 'غير ذلك']))), el(doc, 'span', {}, `${Math.round(count / total * 100)}% (${count})`)))));
  }

  function facts({ games, highest, lowest, averageOpponent, longestWinStreak, longestLossStreak, current, bestWin }: RatingStats): HTMLElement {
    const fact = (name: string, value: Node | string, note = ''): HTMLElement =>
      el(doc, 'div', {}, el(doc, 'dt', {}, name), el(doc, 'dd', {}, el(doc, 'strong', {}, value), ...(note ? [el(doc, 'span', {}, note)] : [])));
    const game = (id: string, text: string): HTMLElement => el(doc, 'a', { href: `/game/${id}`, 'data-route': 'game' }, text);
    const now = { win: t('won', 'فوز'), draw: t('drawn', 'تعادل'), loss: t('lost', 'خسارة') }[current.outcome];
    return el(doc, 'dl', { class: 'rt-facts' },
      fact(t('Rated games', 'مباريات مصنّفة'), String(games)),
      fact(t('Highest', 'أعلى تقييم'), game(highest.gameId, whole(highest.rating)), day(highest.at)),
      fact(t('Lowest', 'أدنى تقييم'), game(lowest.gameId, whole(lowest.rating)), day(lowest.at)),
      fact(t('Average opponent', 'متوسط الخصوم'), whole(averageOpponent)),
      ...(bestWin ? [fact(t('Best win', 'أفضل فوز'), game(bestWin.gameId, whole(bestWin.rating)), bestWin.handle ?? t('Deleted account', 'حساب محذوف'))] : []),
      fact(t('Longest winning run', 'أطول سلسلة فوز'), String(longestWinStreak)),
      fact(t('Longest losing run', 'أطول سلسلة خسارة'), String(longestLossStreak)),
      fact(t('Current run', 'السلسلة الحالية'), `${current.games} ${now}`));
  }

  function drawDetail(): void {
    if (!detail) return;
    detail.hidden = !open;
    if (!open) return detail.replaceChildren();
    const title = el(doc, 'h3', { id: 'rating-stats-title' }, poolName(open));
    if (!stats) {
      const again = el(doc, 'button', { type: 'button', class: 'button' }, t('Try again', 'حاول مجددًا'));
      again.addEventListener('click', () => void show(open));
      return detail.replaceChildren(title, el(doc, 'p', { role: 'status' }, failed ? t('The statistics could not be loaded.', 'تعذّر تحميل الإحصائيات.') : t('Loading…', 'جارٍ التحميل…')), ...(failed ? [again] : []));
    }
    const focused = detail.contains(doc.activeElement) ? doc.activeElement as HTMLInputElement : null, at = focused?.value;
    detail.replaceChildren(
      el(doc, 'div', { class: 'rt-head' }, title, ranges(stats.points)), ratingGraph(doc, i18n, pointsWithin(stats.points, range, Date.now())), facts(stats),
      el(doc, 'div', { class: 'rt-pair' }, record(t('As White', 'بالأبيض'), stats.white), record(t('As Black', 'بالأسود'), stats.black)),
      el(doc, 'div', { class: 'rt-pair' }, endings(t('How they win', 'كيف يفوز'), stats.wonBy), endings(t('How they lose', 'كيف يخسر'), stats.lostBy)));
    const again = focused?.id ? doc.getElementById(focused.id) as HTMLInputElement | null : null;
    again?.focus();
    if (again?.type === 'range') {
      again.value = at!;
      again.dispatchEvent(new Event('input'));
    }
  }

  function draw(): void {
    if (profile) {
      if (profile.ratings.length === 0) {
        renderEmpty(host, { title: i18n.t('profile.ratings.emptyTitle'), body: i18n.t('profile.ratings.emptyBody'), inline: true });
      } else {
        const focused = [...host.children].indexOf(doc.activeElement!);
        host.replaceChildren(...profile.ratings.map((pool) => {
          const number = el(doc, 'span', {}, `${Math.round(pool.rating)} (RD ${Math.round(pool.rd)})`);
          applyLtrIsolation(number);
          const row = el(doc, 'button', { type: 'button', class: 'rating-row', 'aria-pressed': String(pool === open) }, el(doc, 'span', {}, poolName(pool)), number);
          row.addEventListener('click', () => { if (pool !== open || failed) void show(pool); });
          return row;
        }));
        (host.children[focused] as HTMLElement | undefined)?.focus();
      }
    }
    drawDetail();
  }

  return {
    render(next: UserProfile): void {
      profile = next;
      // The pool they played last is what people come to see.
      const played = (pool: RatingView): number => Date.parse(pool.updatedAt ?? '') || 0;
      const latest = next.ratings.reduce<RatingView | null>((top, pool) => (top && played(top) >= played(pool) ? top : pool), null);
      void show(latest);
    },
    relocalize: draw,
    clear(): void {
      asked++;
      profile = open = stats = null;
      host.replaceChildren();
      drawDetail();
    },
  };
}
