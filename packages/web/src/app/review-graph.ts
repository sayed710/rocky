import type { GameReviewMove } from '../api/models.js';
import { GRADE_COLORS, NEUTRAL_GRADE } from '../ui/grade-mark.js';
import { el } from './dom.js';
import { keyClasses, whiteEvaluation } from './review-walk.js';

// Insets keep the first, last and winning dots whole inside the 300 by 80 plot.
const EDGE = 7, SPAN = 300 - 2 * EDGE, SWING = 33;

/** The whole game's evaluation in one picture; press or drag anywhere to go there. */
export function reviewGraph(doc: Document, moves: readonly GameReviewMove[], name: string, visit: (index: number) => void) {
  const last = moves.length - 1;
  const svg = (tag: string, attrs: Record<string, string>): SVGElement => {
    const node = doc.createElementNS('http://www.w3.org/2000/svg', tag) as SVGElement;
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  };
  const x = (i: number): number => last === 0 ? 150 : EDGE + i * SPAN / last;
  const y = (i: number): number => 40 - whiteEvaluation(moves[i]!, true).score * SWING;
  const place = (i: number): string => `M${x(i)} ${y(i)}h0`;
  const colour = (i: number): string => GRADE_COLORS[moves[i]!.classification] ?? NEUTRAL_GRADE;
  // A zero-length round stroke that ignores the plot's stretching stays a true circle at any width.
  const spot = (cls: string, stroke: string): SVGElement =>
    svg('path', { class: cls, stroke, 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' });
  const plot = svg('svg', { viewBox: '0 0 300 80', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const marker = svg('path', { class: 'rg-marker', 'vector-effect': 'non-scaling-stroke' });
  const points = moves.map((_, i) => `${x(i)},${y(i)}`).join(' ');
  plot.append(svg('polygon', { class: 'rg-white', points: `0,80 0,${y(0)} ${points} 300,${y(last)} 300,80` }),
    svg('path', { class: 'rg-level', d: 'M0 40H300', 'vector-effect': 'non-scaling-stroke' }), marker);
  moves.forEach((move, i) => {
    if (!keyClasses.has(move.classification)) return;
    const node = spot('rg-dot', colour(i));
    node.setAttribute('d', place(i));
    plot.append(node);
  });
  const halo = spot('rg-halo', '#fff'), here = spot('rg-here', '');
  plot.append(halo, here);
  const scrub = el(doc, 'input', { type: 'range', min: '0', max: String(last), 'aria-label': name });
  scrub.value = '0';
  scrub.oninput = () => visit(scrub.valueAsNumber);
  const root = el(doc, 'div', { class: 'rg-graph', dir: 'ltr' }, plot, scrub);
  root.onclick = (event) => {
    const rect = root.getBoundingClientRect();
    visit(Math.max(0, Math.min(last, Math.round(((event.clientX - rect.left) / rect.width * 300 - EDGE) * last / SPAN))));
  };
  return {
    root, scrub,
    /** Mark the move on screen; -1 marks none. */
    select(index: number, valueText: string): void {
      const shown = index >= 0;
      marker.setAttribute('d', shown ? `M${x(index)} 0v80` : '');
      for (const node of [halo, here]) node.setAttribute('d', shown ? place(index) : '');
      for (const node of [marker, here]) node.setAttribute('stroke', shown ? colour(index) : 'none');
      scrub.value = String(Math.max(index, 0));
      scrub.setAttribute('aria-valuetext', valueText);
    },
  };
}
