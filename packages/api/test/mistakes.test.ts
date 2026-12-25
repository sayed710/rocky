import test from 'node:test';
import assert from 'node:assert/strict';
import type { AnalysisPort } from '../src/analysis/service.js';
import type { GameReviewOutcome } from '../src/game-review/service.js';
import { GameReviewService } from '../src/game-review/service.js';
import { mistakeCards, nextBox } from '../src/mistakes.js';
import { startHarness } from './helpers.js';

const NOW = new Date('2026-12-25T12:00:00.000Z');
const WHITE = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BLACK = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const player = { userId: 'me', outside: false };

function review(change: object = {}, move: object = {}): GameReviewOutcome {
  return {
    gameId: 'game', variant: 'standard', playerColor: 'white', players: { white: { rating: 1500 }, black: null },
    moves: [{
      ply: 1, san: 'a3', move: 'a2a3', fenBefore: WHITE, classification: 'blunder', winBefore: 0.6, winAfter: 0.2,
      assessment: { before: { evalKind: 'cp', evalValue: 100 }, bestMove: 'e2e4', bestLine: ['e2e4', 'e7e5'] }, alternative: null, ...move,
    }],
    ...change,
  } as unknown as GameReviewOutcome;
}
const cards = (change?: object, move?: object) => mistakeCards(review(change, move), player, () => 'id', NOW);

test('a review keeps its own player’s real mistakes, with every move that solves them', () => {
  assert.deepEqual(cards(), [{
    id: 'id', userId: 'me', gameId: 'game', outside: false, ply: 1, fen: WHITE, played: 'a2a3', accepted: ['e2e4'], line: ['e2e4', 'e7e5'],
    grade: 'blunder', dueAt: NOW,
  }]);
  const other = (value: number, move = 'd2d4') => cards({}, { alternative: { move, evaluation: { kind: 'cp', value } } })[0]!.accepted;
  assert.deepEqual(other(90), ['e2e4', 'd2d4']);
  assert.deepEqual(other(20), ['e2e4'], 'a clearly weaker second choice is not an answer');
  assert.deepEqual(mistakeCards(review({ players: { white: { rating: 2400 }, black: null } }, { alternative: { move: 'd2d4', evaluation: { kind: 'cp', value: 55 } } }), player, () => 'id', NOW)[0]!.accepted,
    ['e2e4', 'd2d4'], 'how strong the player is does not change what is right');
  assert.deepEqual(other(90, 'a2a3'), ['e2e4'], 'the mistake itself is never an answer');

  for (const kept of ['mistake', 'miss', 'missed_win']) assert.equal(cards({}, { classification: kept }).length, 1, kept);
  for (const skipped of ['inaccuracy', 'good', 'book', 'brilliant']) assert.equal(cards({}, { classification: skipped }).length, 0, skipped);
  assert.equal(cards({}, { fenBefore: BLACK }).length, 0, 'the opponent’s mistake');
  assert.equal(cards({ playerColor: null }).length, 0, 'nobody’s game');
  assert.equal(cards({ variant: 'atomic' }).length, 0);
  assert.equal(cards({}, { assessment: { bestMove: null, bestLine: [] } }).length, 0);
});

test('a card comes back after longer and longer waits until it is memorised', () => {
  const days: (number | null)[] = [];
  let box = 0;
  for (let i = 0; i < 5; i++) {
    const next = nextBox({ box }, true, NOW);
    box = next.box;
    days.push(next.dueAt && (next.dueAt.getTime() - NOW.getTime()) / 86_400_000);
  }
  assert.deepEqual(days, [1, 3, 7, 21, null]);
  assert.deepEqual(nextBox({ box: 4 }, false, NOW), { box: 0, dueAt: new Date(NOW.getTime() + 600_000) });
});

test('reviewing a game puts its mistakes into practice, and an answer schedules them', async () => {
  const analysis: AnalysisPort = {
    analyze: async ({ fen, variant }) => ({
      fen, variant, applied: { depth: 16, movetimeMs: 500, multiPv: 2 },
      lines: [{ multipv: 1, evaluation: { type: 'cp', value: 20 }, principalVariation: ['a2a3'], depth: 16, nodes: 1, nps: 1, timeMs: 1 }],
    }),
    supportsVariant: () => true, supportsMultiPv: () => true, canSatisfyLimits: () => true,
  };
  const gameReview = new GameReviewService({
    archive: { async finishedGameForReview() { return undefined; } }, analysis,
    createMoveAssessment: () => ({
      async predict({ fen, variant, move }) {
        const lost = move === 'g2g4';
        return {
          fen, variant, move, classification: lost ? 'blunder' : 'ok', before: { evalKind: 'cp', evalValue: 0, evalLabel: '' },
          after: { kind: 'evaluation', evalKind: 'cp', evalValue: lost ? -900 : 0, evalLabel: '' },
          centipawnLoss: lost ? 900 : 0, bestMove: lost ? 'd2d4' : move, bestLine: [lost ? 'd2d4' : move], depth: 16,
        };
      },
    }),
  });
  const h = await startHarness({}, { gameReview });
  try {
    const me = await h.makeUser('learner');
    const other = await h.makeUser('bystander');
    const body = { variant: 'standard', moves: ['f2f3', 'e7e5', 'g2g4', 'd8h4'], result: '0-1', playerColor: 'white' };
    const url = '/v1/me/mistakes';
    assert.equal((await h.json('GET', url)).status, 401);
    assert.deepEqual((await h.json('GET', url, { token: me.token })).body, { cards: [], due: 0, learning: 0, memorised: 0, nextAt: null });

    for (let i = 0; i < 2; i++) assert.equal((await h.json('POST', '/v1/analysis/review', { token: me.token, body })).status, 200);
    const set = (await h.json('GET', url, { token: me.token })).body;
    assert.equal(set.due, 1, 'the same review twice keeps one card');
    const [card] = set.cards;
    assert.deepEqual([card.played, card.accepted, card.ply, card.box, card.gameId], ['g2g4', ['d2d4'], 3, 0, null]);
    assert.equal((await h.json('GET', url, { token: other.token })).body.due, 0);

    const answer = `${url}/${card.id}/answer`;
    assert.equal((await h.json('POST', answer, { token: other.token, body: { right: true } })).status, 404);
    assert.equal((await h.json('POST', answer, { token: me.token, body: { right: 'yes' } })).status, 422);
    const next = await h.json('POST', answer, { token: me.token, body: { right: true } });
    assert.equal(next.status, 200);
    assert.equal(next.body.box, 1);
    assert.equal((await h.json('POST', answer, { token: me.token, body: { right: true } })).status, 409);
    const waiting = (await h.json('GET', url, { token: me.token })).body;
    assert.deepEqual([waiting.due, waiting.learning, waiting.nextAt], [0, 1, next.body.dueAt]);

    assert.equal((await h.json('DELETE', `${url}/${card.id}`, { token: other.token })).status, 204);
    assert.equal((await h.json('GET', url, { token: me.token })).body.learning, 1);
    assert.equal((await h.json('DELETE', `${url}/${card.id}`, { token: me.token })).status, 204);
    assert.equal((await h.json('GET', url, { token: me.token })).body.learning, 0);
  } finally {
    await h.close();
  }
});
