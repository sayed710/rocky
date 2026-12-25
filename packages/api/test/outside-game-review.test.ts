import test from 'node:test';
import assert from 'node:assert/strict';
import type { AnalysisPort } from '../src/analysis/service.js';
import { GameReviewService } from '../src/game-review/service.js';
import { outsideGameForReview } from '../src/game-review/outside-game.js';
import { startHarness } from './helpers.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const MATE = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];
const analysis: AnalysisPort = {
  analyze: async ({ fen, variant }) => ({
    fen, variant, applied: { depth: 16, movetimeMs: 500, multiPv: 2 },
    lines: [{ multipv: 1, evaluation: { type: 'cp', value: 20 }, principalVariation: ['a2a3'], depth: 16, nodes: 1, nps: 1, timeMs: 1 }],
  }),
  supportsVariant: () => true,
  supportsMultiPv: () => true,
  canSatisfyLimits: () => true,
};

test('a game played elsewhere is replayed by the rules and keeps one id', () => {
  const outside = { variant: 'standard', moves: MATE, result: '0-1', playerColor: 'black', ratings: { white: null, black: 1200 } } as const;
  const game = outsideGameForReview(outside);
  assert.equal(game.termination, 'checkmate');
  assert.deepEqual(game.moves.map((move) => [move.ply, move.san, move.by]), [[1, 'f3', 'w'], [2, 'e5', 'b'], [3, 'g4', 'w'], [4, 'Qh4#', 'b']]);
  assert.equal(game.moves[0]!.fenBefore, START);
  assert.equal(outsideGameForReview({ ...outside }).gameId, game.gameId);
  assert.notEqual(outsideGameForReview({ ...outside, moves: MATE.slice(0, 2) }).gameId, game.gameId);
  assert.throws(() => outsideGameForReview({ ...outside, moves: ['e2e5'] }), { code: 'validation_failed' });
  assert.throws(() => outsideGameForReview({ ...outside, fen: '8/8/8/8/8/8/8/8 w - - 0 1' }), { code: 'validation_failed' });
});

test('POST /v1/analysis/review reviews both sides in batches and refuses a player with a live game', async () => {
  const service = new GameReviewService({
    archive: { async finishedGameForReview() { throw new Error('the archive is not asked'); } },
    analysis,
    createMoveAssessment: () => ({
      async predict({ fen, variant, move }) {
        return {
          fen, variant, move, classification: 'ok', before: { evalKind: 'cp', evalValue: 20, evalLabel: '+0.20' },
          after: { kind: 'evaluation', evalKind: 'cp', evalValue: 10, evalLabel: '' }, centipawnLoss: 10, bestMove: move, bestLine: [move], depth: 16,
        };
      },
    }),
  });
  const h = await startHarness({}, { gameReview: service });
  try {
    const url = '/v1/analysis/review';
    const reader = await h.makeUser('outsidereader');
    // Longer than one batch, by walking the knights out and back.
    const moves = Array.from({ length: 20 }, (_, i) => ['g1f3', 'g8f6', 'f3g1', 'f6g8'][i % 4]!);
    const body = { variant: 'standard', moves, result: '1/2-1/2', playerColor: 'white', whiteRating: 1450 };
    assert.equal((await h.json('POST', url, { body })).status, 401);
    for (const wrong of [{ moves: [] }, { moves: ['e2e5'] }, { result: '*' }, { fen: 'nonsense' }, { playerColor: 'green' }, { whiteRating: 9000 }, { extra: 1 }]) {
      assert.equal((await h.json('POST', url, { token: reader.token, body: { ...body, ...wrong } })).status, 422, JSON.stringify(wrong));
    }

    // Leaving the cursor out begins a review too, so nobody is left with half of one.
    const first = await h.json('POST', url, { token: reader.token, body });
    assert.equal(first.status, 202);
    assert.equal(first.body.total, 20);
    // The cursor belongs to that game only.
    assert.equal((await h.json('POST', `${url}?batch=${first.body.next}`, { token: reader.token, body: { ...body, moves: MATE, result: '0-1' } })).status, 409);
    const done = await h.json('POST', `${url}?batch=${first.body.next}`, { token: reader.token, body });
    assert.equal(done.status, 200);
    assert.equal(done.body.moves.length, 20);
    assert.equal(done.body.playerColor, 'white');
    assert.equal(done.body.players.white.rating, 1450);
    assert.equal(done.body.players.black.rating, null);

    const nobody = await h.json('POST', url, { token: reader.token, body: { variant: 'standard', moves: MATE, result: '0-1' } });
    assert.equal(nobody.body.playerColor, null);

    const opponent = await h.makeUser('outsideopponent');
    await h.repos.events.append('00000000-0000-7000-8000-000000000901', -1, [{
      type: 'GameCreated', gameId: '00000000-0000-7000-8000-000000000901', variant: 'standard', initialFen: START,
      timeControl: { initialMs: 300_000, incrementMs: 0, delayMs: 0, kind: 'sudden_death' },
      players: { white: reader.userId, black: opponent.userId }, rated: false, at: 1_700_000_000_000,
    }]);
    const live = await h.json('POST', url, { token: reader.token, body });
    assert.equal(live.status, 409);
    assert.equal(live.body.error.details.reason, 'active_human_game');
  } finally {
    await h.close();
  }
});
