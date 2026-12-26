import { Position, validateFen, type Variant } from '@chess-platform/core';
import type { AnalysisEvaluation } from '../api/models.js';

/** One position of an analysis. The first child is the main line; the others are variations. */
export interface MoveNode {
  readonly parent: MoveNode | null;
  readonly position: Position;
  readonly fen: string;
  /** Empty for the starting position. */
  readonly uci: string;
  readonly san: string;
  /** Half-moves from the starting position. */
  readonly ply: number;
  comment: string;
  /** What the player who made this move had left on the clock, in seconds, when the game says so. */
  clock?: number;
  /** What an engine made of the position after this move, for the side to move, when the game says so. */
  told?: AnalysisEvaluation;
  children: readonly MoveNode[];
}

/** PGN tags as written, by name. */
export type PgnTags = Readonly<Record<string, string>>;
export interface ParsedGame { readonly root: MoveNode; readonly tags: PgnTags }

const MAX_PLIES = 3000;
const RESULTS: ReadonlySet<string> = new Set(['1-0', '0-1', '1/2-1/2', '*']);
const VARIANTS: ReadonlySet<string> = new Set<Variant>(
  ['standard', 'chess960', 'kingofthehill', 'atomic', 'crazyhouse', 'threecheck', 'horde', 'racingkings']);

/** A variant by any usual spelling of its name (`Three-check`); standard chess when it is not one we know. */
export function variantNamed(name: string): Variant {
  const plainName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (VARIANTS.has(plainName) ? plainName : 'standard') as Variant;
}

export function startNode(position: Position): MoveNode {
  return { parent: null, position, fen: position.fen(), uci: '', san: '', ply: 0, comment: '', children: [] };
}

/** A position someone typed or built. Throws when it cannot be played on. */
export function positionFrom(fen: string, variant: Variant = 'standard'): Position {
  const fields = fen.trim().split(/\s+/);
  // Boards are often shared with only the placement and the side to move.
  const whole = [...fields, ...['w', '-', '-', '0', '1'].slice(Math.max(0, fields.length - 1))].join(' ');
  validateFen(whole, variant);
  return Position.fromFen(whole, variant);
}

/** The node after `uci`, reusing one that is already there. Null for an illegal move. */
export function playMove(node: MoveNode, uci: string): MoveNode | null {
  const known = node.children.find((child) => child.uci === uci);
  if (known) return known;
  const move = node.position.legalMoves().find((m) => node.position.toUci(m) === uci);
  if (!move) return null;
  const position = node.position.play(move);
  const child: MoveNode = {
    parent: node, position, fen: position.fen(), uci, san: node.position.toSan(move), ply: node.ply + 1, comment: '', children: [],
  };
  node.children = [...node.children, child];
  return child;
}

/** The moves that lead to a node, the starting position left out. */
export function pathTo(node: MoveNode): MoveNode[] {
  const path: MoveNode[] = [];
  for (let at: MoveNode | null = node; at?.parent; at = at.parent) path.unshift(at);
  return path;
}

export function rootOf(node: MoveNode): MoveNode {
  let at = node;
  while (at.parent) at = at.parent;
  return at;
}

/** The end of the line that goes through `node`. */
export function lineEnd(node: MoveNode): MoveNode {
  let at = node;
  while (at.children[0]) at = at.children[0];
  return at;
}

export function onMainLine(node: MoveNode): boolean {
  return pathTo(node).every((at) => at.parent?.children[0] === at);
}

/** Take a move and everything after it out of the tree; returns the position before it. */
export function removeFrom(node: MoveNode): MoveNode {
  const { parent } = node;
  if (!parent) return node;
  parent.children = parent.children.filter((child) => child !== node);
  return parent;
}

/** Make the line through `node` the main one. */
export function promoteLine(node: MoveNode): void {
  for (const at of pathTo(node)) {
    const parent = at.parent!;
    parent.children = [at, ...parent.children.filter((child) => child !== at)];
  }
}

// Move numbers, results and numeric glyphs are skipped; `Nf3!?` keeps only the move.
const TOKENS = /\{([^}]*)\}|;([^\n]*)|([()])|\$\d+|\d+\.+|[^\s(){};]+/g;
const plain = (san: string): string => san.replace(/[+#!?]+$/, '').replaceAll('0', 'O');

function playSan(node: MoveNode, token: string): MoveNode {
  const { position } = node;
  const wanted = plain(token);
  // Naming a move is slow, so only moves to the square the token ends on are named. Castling names no square.
  const to = /([a-h][1-8])(?:=?[NBRQnbrq])?$/.exec(wanted)?.[1];
  const move = position.legalMoves().find((m) => {
    const uci = position.toUci(m);
    return uci === token || ((!to || uci.slice(2, 4) === to) && plain(position.toSan(m)) === wanted);
  });
  const next = move && playMove(node, position.toUci(move));
  if (!next) throw new Error(`Illegal move ${token}`);
  return next;
}

/** Read the first game of a PGN with its variations and comments. Throws on anything unplayable. */
export function parsePgn(text: string): ParsedGame {
  const tags: Record<string, string> = {};
  const header = /^\s*\[(\w+)\s+"((?:[^"\\]|\\.)*)"\s*\]/;
  let rest = text.replace(/^\uFEFF/, '');
  for (let tag = header.exec(rest); tag; tag = header.exec(rest)) {
    tags[tag[1]!] = tag[2]!.replace(/\\(.)/g, '$1');
    rest = rest.slice(tag[0].length);
  }
  const variant = variantNamed(tags['Variant'] ?? '');
  const root = startNode(tags['FEN'] ? positionFrom(tags['FEN'], variant) : Position.initial(variant));
  // Another game in the same file starts with its own tags.
  const next = rest.search(/\n\s*\[\w+\s+"/);
  const moves = next < 0 ? rest : rest.slice(0, next);

  let at = root;
  let plies = 0;
  const branches: MoveNode[] = [];
  for (const [token, braced, line, paren] of moves.matchAll(TOKENS)) {
    if (paren === '(') {
      if (!at.parent) throw new Error('Variation before a move');
      branches.push(at);
      at = at.parent;
    } else if (paren === ')') {
      const back = branches.pop();
      if (!back) throw new Error('Unopened variation');
      at = back;
    } else if (braced !== undefined || line !== undefined) {
      const clock = /\[%clk\s+(\d+):(\d+):(\d+)/.exec(braced ?? '');
      if (clock && at.parent) at.clock = Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
      const told = /\[%eval\s+(#?)([+-]?\d+(?:\.\d+)?)/.exec(braced ?? '');
      if (told && at.parent) {
        const mate = told[1] !== '', white = mate ? Number(told[2]) : Math.round(Number(told[2]) * 100);
        at.told = { type: mate ? 'mate' : 'cp', value: at.position.turn === 'b' ? -white : white };
      }
      // Clock and evaluation commands are for programs, not readers.
      const comment = (braced ?? line ?? '').replace(/\[%[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
      if (comment) at.comment = at.comment ? `${at.comment} ${comment}` : comment;
    } else if (RESULTS.has(token)) {
      if (!branches.length) break;
    } else if (!/^(\$\d+|\d+\.+|[!?]+|\.+)$/.test(token)) {
      if (++plies > MAX_PLIES) throw new Error('Too many moves');
      at = playSan(at, token);
    }
  }
  if (branches.length) throw new Error('Unclosed variation');
  return { root, tags };
}

/** `1.` before White's moves; `1...` where Black's move would otherwise look like White's. */
export function moveNumber(node: MoveNode, always = false): string {
  const [, turn, , , , full] = node.fen.split(' ');
  if (turn === 'b') return `${full}.`;
  return always ? `${Number(full) - 1}...` : '';
}

/** `resumed` when something stands between the previous move and this one, so Black's move needs its number. */
function movesText(from: MoveNode, resumed = true): string {
  const parts: string[] = [];
  for (let parent = from; parent.children[0];) {
    const [main, ...others] = parent.children as [MoveNode, ...MoveNode[]];
    const write = (node: MoveNode, always: boolean): string =>
      [moveNumber(node, always), node.san, node.comment && `{ ${node.comment.replaceAll('}', ')')} }`].filter(Boolean).join(' ');
    parts.push(write(main, resumed));
    for (const other of others) parts.push(`(${[write(other, true), movesText(other, other.comment !== '')].filter(Boolean).join(' ')})`);
    resumed = others.length > 0 || main.comment !== '';
    parent = main;
  }
  return parts.join(' ');
}

/** Write the whole tree. A position that is not the usual start gets the tags that say so. */
export function toPgn(root: MoveNode, tags: PgnTags = {}): string {
  const { variant } = root.position;
  const custom = root.fen !== Position.initial(variant).fen();
  const result = RESULTS.has(tags['Result'] ?? '') ? tags['Result']! : '*';
  const { SetUp: _setUp, FEN: _fen, Variant: _variant, ...kept } = tags;
  const all: Record<string, string> = {
    Event: '?', Site: '?', Date: '????.??.??', Round: '?', White: '?', Black: '?', ...kept, Result: result,
    ...(variant === 'standard' ? {} : { Variant: variant }),
    ...(custom ? { SetUp: '1', FEN: root.fen } : {}),
  };
  const head = Object.entries(all).map(([name, value]) => `[${name} "${value.replace(/["\\]/g, '\\$&')}"]`).join('\n');
  const opening = root.comment ? `{ ${root.comment.replaceAll('}', ')')} } ` : '';
  return `${head}\n\n${opening}${[movesText(root), result].filter(Boolean).join(' ')}\n`;
}
