import type { I18nManager } from '../i18n/manager.js';
import { dateLocale } from '../i18n/metadata.js';
import { el } from './dom.js';

export interface RatingPoint { readonly at: string; readonly rating: number }
/** The plot is 100 by 100 and stretched to its box, so nothing in it may depend on a shape. */
const STEPS = [10, 20, 25, 50, 100, 200, 250, 500, 1000] as const;

/** Round numbers that cover the ratings, two to five of them. */
export function ratingTicks(low: number, high: number): number[] {
  const step = STEPS.find((size) => Math.ceil((high + 1) / size) - Math.floor((low - 1) / size) <= 4) ?? 2000;
  const first = Math.floor((low - 1) / step), last = Math.ceil((high + 1) / step);
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
}

/** How a rating moved, with a slider to read any point of it (ADR-0186). */
export function ratingGraph(doc: Document, i18n: I18nManager, points: readonly RatingPoint[]): HTMLElement {
  const t = (en: string, arabic: string): string => (i18n.locale === 'ar' ? arabic : en);
  const day = (at: string | number): string => new Date(at).toLocaleDateString(dateLocale(i18n.locale), { day: 'numeric', month: 'short', year: 'numeric' });
  const whole = (value: number): string => String(Math.round(value));
  const ratings = points.map((point) => point.rating), times = points.map((point) => Date.parse(point.at));
  const ticks = ratingTicks(Math.min(...ratings), Math.max(...ratings));
  const low = ticks[0]!, high = ticks.at(-1)!, start = times[0]!, span = Math.max(1, times.at(-1)! - start);
  const x = (i: number): number => (points.length === 1 ? 50 : (times[i]! - start) / span * 100);
  const y = (rating: number): number => 100 - (rating - low) / (high - low) * 100;
  const svg = (tag: string, attrs: Record<string, string>): SVGElement => {
    const node = doc.createElementNS('http://www.w3.org/2000/svg', tag) as SVGElement;
    for (const [key, value] of Object.entries({ 'vector-effect': 'non-scaling-stroke', ...attrs })) node.setAttribute(key, value);
    return node;
  };
  const line = points.map((point, i) => `${x(i)} ${y(point.rating)}`).join('L');
  const marker = svg('path', { class: 'rt-marker' }), here = svg('path', { class: 'rt-here' });
  const plot = svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  plot.append(...ticks.map((tick) => svg('path', { class: 'rt-grid', d: `M0 ${y(tick)}H100` })),
    svg('path', { class: 'rt-area', d: `M${x(0)} 100L${line}L${x(points.length - 1)} 100Z` }),
    svg('path', { class: 'rt-line', d: `M${line}${points.length === 1 ? 'h0' : ''}` }), marker, here);

  const readout = el(doc, 'p', { class: 'rt-readout' });
  const scrub = el(doc, 'input', { type: 'range', id: 'rt-scrub', min: '0', max: String(points.length - 1), 'aria-label': t('Rating over time', 'التقييم مع الوقت') });
  const select = (i: number): void => {
    const point = points[i]!;
    const change = Math.round(point.rating) - Math.round(ratings[0]!);
    scrub.value = String(i);
    scrub.setAttribute('aria-valuetext', `${whole(point.rating)}, ${day(point.at)}`);
    marker.setAttribute('d', `M${x(i)} 0V100`);
    here.setAttribute('d', `M${x(i)} ${y(point.rating)}h0`);
    const moved = el(doc, 'bdi', { dir: 'ltr' }, change > 0 ? `+${change}` : change < 0 ? `−${-change}` : '±0');
    readout.replaceChildren(el(doc, 'strong', {}, whole(point.rating)), el(doc, 'span', {}, day(point.at)),
      ...(points.length > 1 ? [el(doc, 'span', {}, moved, ` ${t('since', 'منذ')} ${day(start)}`)] : []));
  };
  scrub.addEventListener('input', () => select(scrub.valueAsNumber));
  const box = el(doc, 'div', { class: 'rt-plot' }, plot, scrub);
  // Places follow the dates, so the nearest one to the pointer is looked up and not left to the slider.
  const point = (event: PointerEvent | MouseEvent): void => {
    const rect = box.getBoundingClientRect();
    const at = start + (event.clientX - rect.left) / rect.width * span;
    let nearest = 0;
    times.forEach((time, i) => { if (Math.abs(time - at) <= Math.abs(times[nearest]! - at)) nearest = i; });
    select(nearest);
  };
  box.addEventListener('pointermove', point);
  box.addEventListener('pointerleave', () => select(points.length - 1));
  box.addEventListener('click', point);
  select(points.length - 1);

  return el(doc, 'div', { class: 'rt-graph' }, readout,
    el(doc, 'div', { class: 'rt-frame', dir: 'ltr' },
      el(doc, 'div', { class: 'rt-ticks', 'aria-hidden': 'true' }, ...[...ticks].reverse().map((tick) => el(doc, 'span', {}, String(tick)))), box),
    el(doc, 'div', { class: 'rt-dates', dir: 'ltr', 'aria-hidden': 'true' }, ...(points.length > 1 ? [start, times.at(-1)!] : [start]).map((time) => el(doc, 'span', { dir: 'auto' }, day(time)))));
}
