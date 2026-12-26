import { gradeMark } from '../ui/grade-mark.js';
import { el } from './dom.js';
import { moveNumber, type MoveNode } from './move-tree.js';

/** The main line in two columns, with every variation written out under the move it replaces. Nothing after `until` is told. */
export function moveTable(doc: Document, root: MoveNode, current: MoveNode, gradeOf: (node: MoveNode) => string | undefined,
  visit: (node: MoveNode) => void, until?: MoveNode): HTMLElement[] {
  const move = (node: MoveNode, number = ''): HTMLButtonElement => {
    const grade = gradeOf(node);
    const button = el(doc, 'button', { type: 'button', class: 'lab-move', dir: 'ltr' },
      ...(grade ? [gradeMark(doc, grade)] : []), number + node.san);
    if (node === current) button.setAttribute('aria-current', 'step');
    button.addEventListener('click', () => visit(node));
    return button;
  };
  const note = (node: MoveNode): Node[] => (node.comment ? [el(doc, 'span', { class: 'lab-note', dir: 'auto' }, node.comment)] : []);

  /** A variation in running text; its own side lines sit inside round brackets. */
  function running(first: MoveNode): Node[] {
    const out: Node[] = [move(first, moveNumber(first, true)), ...note(first)];
    let resumed = false;
    for (let at = first; at.children[0];) {
      const [next, ...others] = at.children as [MoveNode, ...MoveNode[]];
      out.push(move(next, moveNumber(next, resumed)), ...note(next));
      for (const other of others) out.push(el(doc, 'span', { class: 'lab-side-line' }, '(', ...running(other), ')'));
      resumed = others.length > 0;
      at = next;
    }
    return out;
  }

  const rows: HTMLElement[] = note(root).map((text) => el(doc, 'div', { class: 'lab-variation' }, text));
  let row: HTMLElement | null = null;
  for (let at = root; at.children[0] && at !== until;) {
    const [main, ...others] = at.children as [MoveNode, ...MoveNode[]];
    const white = moveNumber(main) !== '';
    if (white || !row) {
      row = el(doc, 'div', { class: 'lab-row', dir: 'ltr' }, el(doc, 'span', { class: 'lab-number' }, moveNumber(main, true).replace('...', '.')));
      if (!white) row.append(el(doc, 'span', { class: 'lab-gap' }, '…'));
      rows.push(row);
    }
    row.append(move(main));
    if (others.length || main.comment) {
      for (const text of note(main)) rows.push(el(doc, 'div', { class: 'lab-variation' }, text));
      for (const other of others) rows.push(el(doc, 'div', { class: 'lab-variation', dir: 'ltr' }, ...running(other)));
      row = null;
    }
    at = main;
  }
  return rows;
}
