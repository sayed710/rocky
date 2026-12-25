import test from 'node:test';
import assert from 'node:assert/strict';
import { coachSummary, reviewSummary } from '../src/app/review-summary.js';
import type { GameReviewClassification, GameReviewMove, GameReviewPlayer, GameReviewResponse } from '../src/api/models.js';
import { createFakeDoc } from './support/localization-dom.js';
import type { FakeElement } from './support/localization-dom.js';

const NONE: Record<GameReviewClassification, number> = {
  brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, book: 0,
  inaccuracy: 0, mistake: 0, miss: 0, blunder: 0, missed_win: 0,
};

/** One reviewed ply; `chances` are the mover's expected points before and after it. */
function move(ply: number, chances?: readonly [number, number], classification: GameReviewClassification = 'good'): GameReviewMove {
  const fen = `4k3/8/8/8/8/8/8/4K3 ${ply % 2 ? 'w' : 'b'} - - 0 1`;
  return {
    ply, san: 'Qd5', move: 'd1d5', fenBefore: fen, classification,
    assessment: {
      fen, variant: 'standard', move: 'd1d5', classification: 'ok',
      before: { evalKind: 'cp', evalValue: 0, evalLabel: '0.00' },
      after: { kind: 'evaluation', evalKind: 'cp', evalValue: 0, evalLabel: '0.00' },
      centipawnLoss: 0, bestMove: 'd1d5', bestLine: ['d1d5'], depth: 16,
    },
    ...(chances ? { winBefore: chances[0], winAfter: chances[1] } : {}),
  };
}

function player(patch: Partial<GameReviewPlayer> = {}): GameReviewPlayer {
  return {
    rating: 1500, accuracy: 87.44, gameRating: 1650,
    phases: { opening: 95, middlegame: 80.5, endgame: null },
    summary: { ...NONE, best: 7, miss: 1, missed_win: 2, book: 4 }, ...patch,
  };
}

type Patch = Partial<Omit<GameReviewResponse, 'isPartial' | 'cutoffReason'>>;
function review(patch: Patch = {}): GameReviewResponse {
  return {
    gameId: 'g', variant: 'standard', playerColor: 'white', result: '1-0', termination: 'checkmate',
    moves: [], summary: NONE, totalPlayerMoves: 0, analyzedPlayerMoves: 0, isPartial: false, ...patch,
  };
}

const same = (value: string) => value;
const render = (value: GameReviewResponse, ar = false, names?: Parameters<typeof reviewSummary>[4]) =>
  reviewSummary(createFakeDoc(), value, ar, same, names) as unknown as FakeElement;
/** Visible text of each cell in a row, in document order. */
const row = (root: FakeElement, name: string) =>
  root.querySelector(`#rs-${name}`)?.closest('tr')?.children.map((cell) => cell.textContent);

test('leads to practice when the player’s own side slipped in ordinary chess', () => {
  const moves = [move(1, [0.9, 0.3], 'blunder'), move(2, [0.9, 0.3], 'blunder'), move(3, [0.9, 0.5], 'missed_win'), move(5, [0.6, 0.5], 'inaccuracy')];
  const link = (patch: Patch) => render(review({ moves, players: { white: player(), black: player() }, ...patch })).querySelector('.rs-learn');
  assert.match(link({})?.textContent ?? '', /^Learn from your mistakes · \u20662\u2069$/);
  assert.equal(link({ playerColor: null }), null);
  assert.equal(link({ variant: 'atomic' }), null);
  assert.equal(link({ moves: [moves[3]!] }), null);
});

test('compares both sides and merges the two kinds of missed chance', () => {
  const root = render(review({ players: { white: player(), black: player({ accuracy: 60, summary: { ...NONE, blunder: 3 } }) } }));

  assert.equal(root.tagName, 'SECTION');
  assert.equal(root.className, 'rs');
  assert.deepEqual(row(root, 'accuracy'), ['87.4', 'Accuracy', '60.0']);
  assert.deepEqual(row(root, 'best'), ['7', 'Best move', '0']);
  assert.deepEqual(row(root, 'miss'), ['3', 'Miss', '0']);
  assert.deepEqual(row(root, 'blunder'), ['0', 'Blunder', '3']);
  assert.equal(row(root, 'missed_win'), undefined);
  assert.deepEqual(row(root, 'rating'), ['1650', 'Game ratingestimate', '1650']);
});

test('every number names its side and its row for a screen reader', () => {
  const root = render(review({ players: { white: player(), black: player() } }));
  const cells = root.querySelector('#rs-best')!.closest('tr')!.querySelectorAll('td');
  assert.deepEqual(cells.map((cell) => cell.getAttribute('headers')), ['rs-white rs-best', 'rs-black rs-best']);
  assert.ok(root.querySelector('#rs-white') && root.querySelector('#rs-black'));
});

test('the header carries names, colours and the You mark', () => {
  const players = { white: player(), black: player() };
  const named = render(review({ players, playerColor: 'black' }), false, { white: 'magnus', black: 'sara' });
  assert.equal(named.querySelector('#rs-white')?.textContent, 'magnusWhite');
  assert.equal(named.querySelector('#rs-black')?.textContent, 'saraBlack · You');
  const plain = render(review({ players }));
  assert.equal(plain.querySelector('#rs-white')?.textContent, 'WhiteYou');
  assert.equal(plain.querySelector('#rs-black')?.textContent, 'Black');
});

test('a side that was not reviewed gets no column and no zeros', () => {
  const root = render(review({ players: { white: null, black: player() }, playerColor: 'black' }));
  assert.equal(root.querySelector('#rs-white'), null);
  assert.deepEqual(row(root, 'accuracy'), ['Accuracy', '87.4']);
  assert.deepEqual(row(root, 'best'), ['Best move', '7']);
  assert.equal(render(review({ players: { white: null, black: null } })).querySelector('table'), null);
});

test('an older API shows counts from the moves and no accuracy', () => {
  const root = render(review({ moves: [move(1, undefined, 'best'), move(2, undefined, 'blunder'), move(3, undefined, 'missed_win')] }));
  assert.deepEqual(row(root, 'best'), ['1', 'Best move', '0']);
  assert.deepEqual(row(root, 'miss'), ['1', 'Miss', '0']);
  assert.deepEqual(row(root, 'blunder'), ['0', 'Blunder', '1']);
  assert.equal(root.querySelector('#rs-accuracy'), null);
  assert.equal(root.querySelector('details'), null);

  const one = render(review({ moves: [move(1, undefined, 'best')] }));
  assert.deepEqual(row(one, 'best'), ['Best move', '1']);
  const empty = render(review());
  assert.equal(empty.children.length, 0);
});

test('null ratings show a dash for one side and drop the row for both', () => {
  const none = player({ gameRating: null });
  assert.deepEqual(row(render(review({ players: { white: none, black: player() } })), 'rating'), ['—', 'Game ratingestimate', '1650']);
  const root = render(review({ players: { white: none, black: none } }));
  assert.equal(root.querySelector('#rs-rating'), null);
  assert.equal(root.querySelector('details')?.children.length, 2);
  const rated = render(review({ players: { white: player(), black: none } }));
  assert.match(rated.querySelector('details')!.textContent, /Game rating is an estimate/);
});

test('phases skip what neither side played and name the opening', () => {
  const players = { white: player(), black: player({ phases: { opening: 70, middlegame: null, endgame: null } }) };
  const opening = { eco: 'B90', name: 'Sicilian Defense: Najdorf', ply: 10 };
  const root = render(review({ players, opening }));
  assert.deepEqual(row(root, 'opening'), ['95.0', 'Opening', '70.0']);
  assert.deepEqual(row(root, 'middlegame'), ['80.5', 'Middlegame', '—']);
  assert.equal(root.querySelector('#rs-endgame'), null);
  assert.equal(root.querySelector('.rs-line')?.textContent, '\u2066Sicilian Defense: Najdorf · B90\u2069');
  assert.equal(root.querySelector('.rs-bar')?.children[0]?.style.inlineSize, '95%');

  const bare = player({ phases: { opening: null, middlegame: null, endgame: null } });
  const unknown = render(review({ players: { white: bare, black: null }, opening }));
  assert.equal(unknown.querySelector('#rs-phases'), null);
  assert.equal(unknown.querySelector('.rs-line')?.textContent, 'Opening: \u2066Sicilian Defense: Najdorf · B90\u2069');
});

test('Show all reveals the quieter classes and reports its state', () => {
  const root = render(review({ players: { white: player(), black: null } }));
  const button = root.querySelector('button')!;
  const hidden = () => root.querySelectorAll('tr').filter((r) => r.hidden).map((r) => r.id);
  const quiet = ['rs-row-excellent', 'rs-row-good', 'rs-row-book', 'rs-row-inaccuracy'];

  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(button.textContent, 'Show all');
  assert.deepEqual(hidden(), quiet);
  assert.equal(button.getAttribute('aria-controls'), quiet.join(' '));
  button.click();
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(button.textContent, 'Show fewer');
  assert.deepEqual(hidden(), []);
  button.click();
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(hidden(), quiet);
});

test('Arabic copy and translated labels leave no English behind', () => {
  const players = { white: player(), black: player() };
  const root = reviewSummary(createFakeDoc(), review({ players }), true, () => 'تصنيف') as unknown as FakeElement;
  assert.deepEqual(row(root, 'accuracy'), ['87.4', 'الدقة', '87.4']);
  assert.equal(root.querySelector('#rs-white')?.textContent, 'الأبيضأنت');
  assert.equal(root.querySelector('button')?.textContent, 'عرض الكل');
  assert.doesNotMatch(root.textContent, /[A-Za-z]/);
});

test('coach: the result and how it came about, from the player’s side', () => {
  const say = (result: GameReviewResponse['result'], termination: string, ar = false) => coachSummary(review({ result, termination }), ar);
  assert.equal(say('1-0', 'checkmate'), 'You won by checkmate.');
  assert.equal(say('0-1', 'timeout'), 'You lost on time.');
  assert.equal(say('1/2-1/2', 'threefold'), 'You drew by threefold repetition.');
  assert.equal(say('1-0', 'something_new'), 'You won.');
  assert.equal(say('0-1', 'toString'), 'You lost.');
  assert.equal(say('1/2-1/2', 'agreement', true), 'تعادلت بالاتفاق.');
  assert.equal(coachSummary(review({ playerColor: 'black', result: '0-1', termination: 'resignation' }), false), 'You won by resignation.');
});

test('coach: names the move that decided the game, whoever played it', () => {
  const moves = [move(1, [0.5, 0.5]), move(2, [0.5, 0.45]), move(3, [0.55, 0.15]), move(4, [0.85, 0.85])];
  assert.equal(coachSummary(review({ result: '0-1', moves }), false),
    'You lost by checkmate. The game turned on \u20662.\u00a0Qd5\u2069, when your winning chances fell from \u206655%\u2069 to \u206615%\u2069.');
  assert.match(coachSummary(review({ result: '0-1', playerColor: 'black', moves }), false),
    /^You won by checkmate\. The game turned on your opponent’s \u20662\.\u00a0Qd5\u2069, when your winning chances rose from \u206645%\u2069 to \u206685%\u2069\.$/);
  assert.match(coachSummary(review({ result: '0-1', moves }), true), /حُسمت المباراة عند \u20662\.\u00a0Qd5\u2069/);
});

test('coach: a partial review never claims to know the turning point', () => {
  const partial: GameReviewResponse = {
    ...review({ result: '0-1', moves: [move(1, [0.55, 0.15])] }), isPartial: true, cutoffReason: 'move_limit',
  };
  assert.match(coachSummary(partial, false), /Your costliest reviewed move was \u20661\.\u00a0Qd5\u2069/);
});

test('coach: a slip the player recovered from is not called decisive', () => {
  const moves = [move(1, [0.6, 0.35]), move(2, [0.65, 0.4]), move(3, [0.6, 0.6])];
  assert.match(coachSummary(review({ moves }), false), /Your costliest reviewed move was/);
});

test('coach: comeback, missed win and saved draw', () => {
  const low = [move(1, [0.5, 0.5]), move(2, [0.9, 0.9]), move(3, [0.1, 0.1])];
  assert.match(coachSummary(review({ moves: low }), false), /You came back from a losing position around move \u20661\u2069\./);
  assert.match(coachSummary(review({ result: '1/2-1/2', termination: 'agreement', moves: low }), false), /You held the draw from a losing position/);
  const slip = [move(1, [0.9, 0.4]), move(3, [0.4, 0.3])];
  assert.match(coachSummary(review({ result: '0-1', moves: slip }), false), /You were winning before \u20661\.\u00a0Qd5\u2069, but that move gave the advantage away\./);
  const unconverted = [move(1, [0.9, 0.9])];
  assert.match(coachSummary(review({ result: '0-1', termination: 'timeout', moves: unconverted }), false), /You had a winning position around move \u20661\u2069 but did not convert it\./);
});

test('coach: close and gradual games need both sides to be known', () => {
  const close = [move(1, [0.5, 0.5]), move(2, [0.5, 0.5])];
  const draw = { result: '1/2-1/2', termination: 'agreement' } as const;
  assert.match(coachSummary(review({ ...draw, moves: close }), false), /The position stayed close in every move\./);
  assert.equal(coachSummary(review({ ...draw, moves: [move(1, [0.5, 0.5])] }), false), 'You drew by agreement. No mistakes or blunders in your reviewed moves.');
  const slide = [move(1, [0.5, 0.45]), move(2, [0.55, 0.5]), move(3, [0.7, 0.65]), move(4, [0.2, 0.1])];
  assert.match(coachSummary(review({ moves: slide }), false), /No single move decided it/);
});

test('coach: without evaluations it falls back to phases, then to the move classes', () => {
  const players = { white: player(), black: null };
  assert.equal(coachSummary(review({ players }), false), 'You won by checkmate. Your strongest phase was the opening (\u206695.0\u2069).');
  assert.equal(coachSummary(review({ players }), true), 'فزت بكش مات. أقوى مراحلك كانت الافتتاح (\u206695.0\u2069).');
  const level = { white: player({ phases: { opening: 80, middlegame: 80, endgame: null } }), black: null };
  assert.equal(coachSummary(review({ players: level }), false), 'You won by checkmate.');
  const moves = [move(1, undefined, 'blunder'), move(2, undefined, 'blunder'), move(3)];
  assert.equal(coachSummary(review({ moves }), false), 'You won by checkmate. Moves worth another look: \u20661\u2069.');
  assert.doesNotMatch(coachSummary(review({ moves: [move(1, [NaN, 0.1])] }), false), /NaN/);
});

test('a game between two engines is told by colour: nobody reading it won or lost', () => {
  const players = { white: player(), black: player() };
  const moves = [move(1, [0.5, 0.5]), move(2, [0.5, 0.45]), move(3, [0.55, 0.15]), move(4, [0.85, 0.85])];
  const say = (patch: Patch, ar = false) => coachSummary(review({ playerColor: null, ...patch }), ar);

  const root = render(review({ players, playerColor: null }), false, { white: 'Stockfish', black: 'Leela' });
  assert.equal(root.querySelector('#rs-white')?.textContent, 'StockfishWhite');
  assert.equal(root.querySelector('#rs-black')?.textContent, 'LeelaBlack');

  assert.equal(say({ result: '0-1', moves }),
    'Black won by checkmate. It turned on \u20662.\u00a0Qd5\u2069, when White’s winning chances fell from \u206655%\u2069 to \u206615%\u2069.');
  assert.match(say({ result: '1-0', moves }), /^White won by checkmate\. The costliest move was \u20662\.\u00a0Qd5\u2069: White’s/);
  assert.equal(say({ result: '1/2-1/2', termination: 'threefold' }), 'The game was drawn by threefold repetition.');
  assert.equal(say({ result: '1-0', termination: 'toString' }), 'White won.');
  assert.match(say({ result: '1-0', moves: [move(1, [0.5, 0.5]), move(2, [0.5, 0.48])] }), /No single move decided it/);
  assert.equal(say({ result: '1/2-1/2', termination: 'threefold' }, true), 'انتهت المباراة بالتعادل بتكرار الوضعية ثلاث مرات.');
  assert.doesNotMatch(say({ result: '0-1', moves }, true) + say({ result: '1-0', moves }, true), /فرصتك|فزت|خسرت/);
});
