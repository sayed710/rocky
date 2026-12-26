/** The free analysis board without its page: the move tree, PGN, grading, the engine queue and practice. */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AnalysisEvaluation, AnalysisLine, AnalysisResponse, AnalyzeRequest } from '../src/api/models.js';
import { readAnalysis } from '../src/app/analysis-open.js';
import { practiceMove } from '../src/app/analysis-practice.js';
import { gradeMove } from '../src/app/move-grade.js';
import { lineEnd, onMainLine, parsePgn, pathTo, playMove, positionFrom, promoteLine, removeFrom, startNode, toPgn, type MoveNode } from '../src/app/move-tree.js';
import { readExtras, readPlacement, writeFen } from '../src/app/position-editor.js';
import { positionEngine } from '../src/app/position-engine.js';
import { onReviewPreferences, reviewPreferences, setReviewPreferences } from '../src/app/review-preferences.js';
import { isSavedAnalysis, savedDescription, savedTags } from '../src/app/saved-analysis.js';
import { keptReview } from '../src/app/review-handoff.js';
import { analysisPath, parseRoute } from '../src/app/router.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const sans = (node: MoveNode): string => pathTo(node).map((at) => at.san).join(' ');
const cp = (value: number): AnalysisEvaluation => ({ type: 'cp', value });
const line = (uci: string, evaluation: AnalysisEvaluation): AnalysisLine => ({ moves: [uci], evaluation, depth: 12 }) as unknown as AnalysisLine;
const answer = (fen: string, ...lines: AnalysisLine[]): AnalysisResponse => ({ fen, variant: 'standard', lines }) as unknown as AnalysisResponse;

test('a PGN keeps its variations, comments, names and special start through a round trip', () => {
  const text = '[White "A \\"B\\" C"]\n[Result "1-0"]\n\n1. e4 {best [%clk 0:01:00] by test} e5 (1... c5 2. Nf3 (2. c3 d5) d6) 2. Nf3!? $1 Nc6 1-0';
  const first = parsePgn(text);
  assert.equal(sans(lineEnd(first.root)), 'e4 e5 Nf3 Nc6');
  const e4 = first.root.children[0]!;
  assert.equal(e4.comment, 'best by test');
  assert.deepEqual(e4.children.map((node) => node.san), ['e5', 'c5']);
  assert.deepEqual(e4.children[1]!.children.map((node) => node.san), ['Nf3', 'c3']);
  assert.equal(first.tags['White'], 'A "B" C');
  const written = toPgn(first.root, first.tags);
  assert.match(written, /1\. e4 \{ best by test \} 1\.\.\. e5 \(1\.\.\. c5 2\. Nf3 \(2\. c3 d5\) 2\.\.\. d6\) 2\. Nf3 Nc6 1-0/);
  assert.equal(toPgn(parsePgn(written).root, parsePgn(written).tags), written);

  const ending = '8/8/8/4k3/8/8/4P3/4K3 b - - 0 1';
  const again = parsePgn(toPgn(startNode(positionFrom(ending))));
  assert.equal(again.root.fen, ending);
});

test('only the first game of a file is read, and castling with zeros is understood', () => {
  const { root } = parsePgn('[White "x"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. 0-0 *\n\n[White "y"]\n\n1. d4 *');
  assert.equal(lineEnd(root).san, 'O-O');
});

test('damaged text is refused instead of opening half of it', () => {
  for (const text of ['', 'hello there', '1. e4 e4', '1. e4 (1. d4', '1. e4 )', '(1. e4)', '9/8/8/8/8/8/8/8 w - - 0 1', '8/8/8/8/8/8/8/8 w - - 0 1']) {
    assert.throws(() => readAnalysis(text), Error, text);
  }
  assert.equal(readAnalysis('8/8/8/4k3/8/8/4P3/4K3').root.position.turn, 'w', 'the side to move may be left out');
});

test('a played move reuses its node, a new one branches, and branches can lead or go', () => {
  const root = startNode(positionFrom(START));
  const e4 = playMove(root, 'e2e4')!;
  assert.equal(playMove(root, 'e2e4'), e4);
  assert.equal(playMove(root, 'e2e5'), null);
  const d4 = playMove(root, 'd2d4')!;
  const d5 = playMove(d4, 'd7d5')!;
  assert.deepEqual([onMainLine(e4), onMainLine(d5)], [true, false]);
  promoteLine(d5);
  assert.deepEqual([onMainLine(e4), onMainLine(d5)], [false, true]);
  assert.equal(removeFrom(d4), root);
  assert.deepEqual(root.children, [e4]);
  assert.equal(removeFrom(root), root, 'the start stays');
});

test('a move is graded by the winning chances it keeps', () => {
  const before = answer(START, line('e2e4', cp(30)), line('d2d4', cp(25)));
  const grade = (uci: string, after: AnalysisEvaluation | null, ended?: number) =>
    gradeMove({ before, variant: 'standard', uci, after, recapture: false, ...(ended === undefined ? {} : { ended }) });
  assert.equal(grade('e2e4', cp(-30)), 'best');
  assert.equal(grade('g1f3', cp(-25)), 'excellent');
  assert.equal(grade('a2a3', cp(10)), 'good');
  assert.equal(grade('h2h4', cp(50)), 'inaccuracy');
  assert.equal(grade('f2f3', cp(110)), 'mistake');
  assert.equal(grade('g2g4', { type: 'mate', value: 3 }), 'blunder');
  assert.equal(grade('g2g4', null, 0), 'blunder', 'a move that loses at once');
  assert.equal(gradeMove({ before: answer(START), variant: 'standard', uci: 'e2e4', after: cp(0), recapture: false }), null);
});

test('the only good move is great, and a sound sacrifice is brilliant', () => {
  const only = answer(START, line('e2e4', cp(150)), line('d2d4', cp(-100)));
  const move = { before: only, variant: 'standard', uci: 'e2e4', after: cp(-150) } as const;
  assert.equal(gradeMove({ ...move, recapture: false }), 'great');
  assert.equal(gradeMove({ ...move, recapture: true }), 'best', 'taking back is no discovery');
  // The queen gives itself up on h7.
  const fen = 'r4rk1/ppp2ppp/8/8/8/3Q4/PPP2PPP/R3R1K1 w - - 0 1';
  const offered = answer(fen, line('d3h7', cp(200)), line('d3d2', cp(20)));
  assert.equal(gradeMove({ before: offered, variant: 'standard', uci: 'd3h7', after: cp(-200), recapture: false }), 'brilliant');
});

/** An engine queue whose searches and waits are finished by hand. */
function queue(analyse: (body: AnalyzeRequest) => Promise<AnalysisResponse>) {
  const waits: { run: () => void; ms: number }[] = [];
  const engine = positionEngine(analyse, () => {}, (run, ms) => {
    const wait = { run, ms };
    waits.push(wait);
    return () => { const at = waits.indexOf(wait); if (at >= 0) waits.splice(at, 1); };
  });
  return { engine, waits, elapse: async () => { waits.splice(0).forEach(({ run }) => run()); for (let i = 0; i < 10; i++) await Promise.resolve(); } };
}

test('the engine asks once per position, most important first, and again only for more lines', async () => {
  const asked: string[] = [];
  const { engine, waits, elapse } = queue(async (body) => { asked.push(`${body.fen} ${body.multiPv}`); return answer(body.fen, line('e2e4', cp(1))); });
  const at = (fen: string) => ({ fen, variant: 'standard' });
  engine.want([at('skipped')], 1);
  engine.want([at('now'), at('before')], 1);
  assert.equal(waits.length, 1, 'a position left at once is never searched');
  await elapse();
  assert.deepEqual(asked, ['now 1', 'before 1']);
  assert.equal(engine.state, 'idle');
  engine.want([at('now')], 1);
  assert.equal(waits.length, 0);
  engine.want([at('now')], 3);
  await elapse();
  assert.deepEqual(asked.slice(2), ['now 3']);
  engine.dispose();
});

test('two engines keep their own answers about one position', async () => {
  const asked: string[] = [];
  const { engine, waits, elapse } = queue(async (body) => {
    asked.push(body.engine ?? 'usual');
    return answer(body.fen, line(body.engine === 'leela' ? 'g1f3' : 'e2e4', cp(1)));
  });
  const usual = { fen: START, variant: 'standard' }, leela = { ...usual, engine: 'leela' as const };
  engine.want([usual], 1);
  await elapse();
  engine.want([leela], 1);
  await elapse();
  assert.deepEqual(asked, ['usual', 'leela']);
  assert.equal(engine.answer(usual)?.lines[0]?.moves[0], 'e2e4');
  assert.equal(engine.answer(leela)?.lines[0]?.moves[0], 'g1f3');
  engine.want([usual], 1);
  assert.equal(waits.length, 0, 'going back to an engine shows what it already said');
  engine.dispose();
});

test('a busy server is asked again later, and a refusal stops the queue', async () => {
  const errors = [{ status: 429 }, { status: 409, details: { reason: 'active_human_game' } }];
  let calls = 0;
  const { engine, waits, elapse } = queue(async () => { calls += 1; throw errors.shift()!; });
  engine.want([{ fen: 'x', variant: 'standard' }], 1);
  await elapse();
  assert.equal(engine.state, 'waiting');
  assert.equal(waits.length, 1);
  await elapse();
  assert.equal(calls, 2);
  assert.equal(engine.state, 'active-game');
  assert.equal(waits.length, 0, 'no endless retry');
  engine.dispose();
});

test('a search that fails after the player moved on makes way for the new question', async () => {
  const asked: string[] = [];
  let fail = (_error: unknown): void => {};
  const { engine, elapse } = queue((body) => {
    asked.push(`${body.engine ?? 'usual'} ${body.multiPv}`);
    return asked.length % 2 === 1 ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve(answer(body.fen, line('e2e4', cp(1))));
  });
  const usual = { fen: START, variant: 'standard' }, leela = { ...usual, engine: 'leela' as const };
  engine.want([usual], 1);
  await elapse();
  engine.want([leela], 1);
  await elapse();
  assert.deepEqual(asked, ['usual 1'], 'one search at a time');
  fail({ status: 503 });
  await elapse();
  assert.deepEqual(asked, ['usual 1', 'leela 1']);
  assert.equal(engine.state, 'idle');

  engine.want([usual], 1);
  await elapse();
  engine.want([usual], 3);
  await elapse();
  fail({ status: 503 });
  await elapse();
  assert.deepEqual(asked.slice(2), ['usual 1', 'usual 3'], 'more lines is a new question too');
  engine.dispose();
});

test('an easier computer may pick a weaker move, never a losing one over a mate', () => {
  const lines = [line('a', cp(100)), line('b', cp(60)), line('c', cp(-150)), line('d', cp(-900))];
  const last = () => 0.999;
  assert.deepEqual((['hard', 'medium', 'easy'] as const).map((level) => practiceMove(lines, level, last)), ['a', 'b', 'c']);
  assert.equal(practiceMove([line('m', { type: 'mate', value: 2 }), line('q', cp(900))], 'easy', last), 'm');
  assert.equal(practiceMove([], 'easy'), null);
});

test('a position built by hand keeps only the castling its kings and rooks allow', () => {
  const placed = readPlacement(START);
  assert.equal(writeFen(placed, 'w', 'KQkq'), START);
  const { h1: _rook, ...without } = placed;
  assert.equal(writeFen(without, 'b', 'KQkq'), 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN1 b Qkq - 0 1');
  assert.equal(writeFen({}, 'w', 'KQkq'), '8/8/8/8/8/8/8/8 w - - 0 1');
});

test('a position opened in the editor and left alone keeps its rules: en passant, counters, pockets and checks', () => {
  const same = (fen: string, variant?: Parameters<typeof writeFen>[4]): void => {
    const [, turn, castling] = fen.split(' ') as [string, string, string];
    assert.equal(writeFen(readPlacement(fen), turn, castling, readExtras(fen), variant), fen);
  };
  same('rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3');
  same('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR[Qn] w KQkq - 12 40', 'crazyhouse');
  same('1Q~2k2n~/8/8/8/8/8/8/4K3[Pp] w - - 3 30', 'crazyhouse');
  same('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 1+3 4 9', 'threecheck');
  same('bnrkrbnq/pppppppp/8/8/8/8/PPPPPPPP/BNRKRBNQ w KQkq - 0 1', 'chess960');
  // The pawn that made the double step is gone, or it is the other side's move.
  const fen = 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3';
  const { f5: _pawn, ...without } = readPlacement(fen);
  assert.match(writeFen(without, 'w', 'KQkq', readExtras(fen)), / w KQkq - 0 3$/);
  assert.match(writeFen(readPlacement(fen), 'b', 'KQkq', readExtras(fen)), / b KQkq - 0 3$/);
});

test('a three-check position opens with its counter, and in the older form without one', () => {
  const canonical = START.replace(' - 0 1', ' - 3+3 0 1');
  for (const fen of [START, canonical]) assert.equal(parsePgn(`[Variant "Three-check"]\n[FEN "${fen}"]\n\n1. e4 *`).root.fen, canonical);
});

test('a saved analysis keeps every tag of its game, and a study written by hand is not one', () => {
  const tags = { White: 'A "B"', Black: 'C', Date: '2026.01.02', Result: '1-0', Opening: 'line\nline' };
  const description = savedDescription(tags);
  assert.equal(isSavedAnalysis(description), true);
  assert.deepEqual(savedTags(description), tags);
  assert.equal(isSavedAnalysis('Analysis board ideas'), false);
  assert.deepEqual(savedTags('Analysis board\nmy own words'), {});
});

test('an analysis link opens the analysis page and leaves out what is usual', () => {
  assert.equal(analysisPath({}), '/analysis');
  assert.equal(analysisPath({ fen: 'f', variant: 'standard' }), '/analysis?fen=f');
  assert.equal(analysisPath({ fen: 'f', variant: 'atomic' }), '/analysis?fen=f&variant=atomic');
  assert.equal(analysisPath({ game: 'g 1', ply: 3, flipped: true }), '/analysis?game=g+1&ply=3&flip=1');
  assert.deepEqual(parseRoute('/analysis'), { name: 'analysis' });
});

/** A document whose browser storage holds exactly `items`. */
function stored(items: Record<string, string>): Document {
  const storage = { getItem: (key: string) => items[key] ?? null, setItem: (key: string, value: string) => { items[key] = value; } };
  return { defaultView: { localStorage: storage, sessionStorage: storage } } as unknown as Document;
}

test('review choices are kept, and a damaged entry falls back field by field', () => {
  const items: Record<string, string> = { 'morphy.review': '{"lines":9,"arrows":false,"bar":"no"}' };
  const doc = stored(items);
  assert.deepEqual([reviewPreferences(doc).lines, reviewPreferences(doc).arrows, reviewPreferences(doc).bar], [3, false, true]);
  let heard = 0;
  const off = onReviewPreferences(doc, () => { heard += 1; });
  setReviewPreferences(doc, { lines: 5 });
  off();
  setReviewPreferences(doc, { engine: false });
  assert.equal(heard, 1);
  assert.deepEqual([reviewPreferences(stored(items)).lines, reviewPreferences(stored(items)).engine], [5, false]);
  assert.equal(reviewPreferences(stored({ 'morphy.review': '{' })).lines, 3);
});

test('a review handed over is read back only for its own game', () => {
  const moves = [{ ply: 1, uci: 'e2e4', grade: 'best', evaluation: { score: 0, text: '0.00' } }];
  const doc = stored({ 'morphy.reviewed': JSON.stringify({ gameId: 'g1', moves }) });
  assert.deepEqual(keptReview(doc, 'g1'), moves);
  assert.deepEqual(keptReview(doc, 'g2'), []);
  assert.deepEqual(keptReview(stored({ 'morphy.reviewed': 'x' }), 'g1'), []);
});
