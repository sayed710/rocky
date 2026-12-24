/** One drawn mark per review grade, shared by the board, the move list, the coach and the summary. */
export const GRADE_COLORS: Record<string, string> = {
  brilliant: '#17b3a0', great: '#5a8fc8', best: '#72a83c', excellent: '#8db451', good: '#7fa58f',
  book: '#b98a62', inaccuracy: '#e6ad1f', mistake: '#ee8a35', miss: '#ee6a5c', missed_win: '#ee6a5c', blunder: '#d83434',
};
export const NEUTRAL_GRADE = '#8b8f8a';

type Shape = readonly [tag: 'path' | 'circle', attrs: Readonly<Record<string, string>>];
const stroke = (d: string, width = '2.5'): Shape =>
  ['path', { d, fill: 'none', stroke: '#fff', 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }];
const dot = (cx: number, r = 1.65): Shape => ['circle', { cx: String(cx), cy: '17.3', r: String(r), fill: '#fff' }];
const bang = (cx: number): Shape[] => [['path', { d: `M${cx - 1.65} 5.2h3.3l-.55 8.8h-2.2z`, fill: '#fff' }], dot(cx)];
const query = (cx: number, width?: string): Shape[] =>
  [stroke(`M${cx - 2.6} 8.4a2.7 2.7 0 1 1 4 2.6c-1 .6-1.4 1.2-1.4 2.4`, width), dot(cx, 1.55)];
const CROSS: readonly Shape[] = [stroke('M8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6', '3')];

const SHAPES: Record<string, readonly Shape[]> = {
  brilliant: [...bang(8.9), ...bang(15.1)],
  great: bang(12),
  best: [['path', { d: 'M12 4.6l2.2 4.7 5.1.6-3.8 3.5 1 5.1-4.5-2.5-4.5 2.5 1-5.1-3.8-3.5 5.1-.6z', fill: '#fff' }]],
  excellent: [['path', { d: 'M6.2 11h2.6v7H6.2zM9.8 11l2.5-5.2c1.6-.2 2.4 1 2 2.6l-.5 2h3.1c1.1 0 1.8.9 1.5 2l-1.1 4.2c-.2.9-.9 1.4-1.8 1.4H9.8z', fill: '#fff' }]],
  good: [stroke('M7 12.5l3.4 3.4L17 8.8', '3')],
  book: [['path', { d: 'M11.4 8.2C9.8 7 7.9 6.6 5.6 6.7v9.5c2.3-.1 4.2.3 5.8 1.5zM12.6 8.2c1.6-1.2 3.5-1.6 5.8-1.5v9.5c-2.3-.1-4.2.3-5.8 1.5z', fill: '#fff' }]],
  inaccuracy: [...query(8.6, '2.3'), ...bang(15.7)],
  mistake: query(12),
  blunder: [...query(8.1, '2.2'), ...query(15.9, '2.2')],
  miss: CROSS,
  missed_win: CROSS,
};

export function gradeMark(doc: Document, grade: string): Element {
  const make = (tag: string, attrs: Readonly<Record<string, string>>, ...children: Element[]): Element => {
    const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    for (const child of children) node.appendChild(child);
    return node;
  };
  const shapes = SHAPES[grade] ?? [['circle', { cx: '12', cy: '12', r: '3', fill: '#fff' }] as const];
  return make('svg', { viewBox: '0 0 24 24', class: 'grade-mark', 'data-grade': grade, 'aria-hidden': 'true' },
    make('circle', { cx: '12', cy: '12', r: '12', fill: GRADE_COLORS[grade] ?? NEUTRAL_GRADE }),
    make('g', {}, ...shapes.map(([tag, attrs]) => make(tag, attrs))));
}
