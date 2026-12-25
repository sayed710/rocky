/** A finished game with a full review, served entirely by mocks. */
import { expect, type Locator, type Page } from '@playwright/test';
import { Position } from '@chess-platform/core';
import type { GameReviewClassification, GameReviewMove, GameReviewPlayer, GameReviewResponse } from '../src/api/models.js';
import { makeFinishedState } from '../test/support/analysis-fixtures.js';

const GAME_ID = 'review-walk-game';
const SESSION = {
  user: { id: 'review-user', handle: 'reviewer', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'review-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
const NONE: Record<GameReviewClassification, number> = {
  brilliant: 0, great: 0, best: 0, excellent: 0, good: 0, book: 0, inaccuracy: 0, mistake: 0, miss: 0, blunder: 0, missed_win: 0,
};

/** Played move, class, evaluation before and after for the mover (`#n` is mate), winning chances, engine line. */
type Row = readonly [string, GameReviewClassification, number | string, number | string, number, number, ...string[]];
const GAME: readonly Row[] = [
  ['e2e4', 'book', 30, 30, 0.53, 0.53, 'e2e4'],
  ['e7e5', 'book', -30, -30, 0.47, 0.47, 'e7e5'],
  ['f1c4', 'book', 30, 10, 0.53, 0.51, 'g1f3'],
  ['b8c6', 'book', -10, -10, 0.49, 0.49, 'g8f6'],
  ['d1h5', 'inaccuracy', 20, -10, 0.52, 0.49, 'g1f3', 'g8f6', 'd2d3'],
  ['g8f6', 'blunder', -10, '#-1', 0.49, 0, 'g7g6', 'h5f3', 'g8f6', 'g1e2', 'f8g7'],
  ['h5f3', 'missed_win', '#1', 0, 1, 0.5, 'h5f7'],
  ['c6d4', 'great', 40, 40, 0.54, 0.54, 'c6d4', 'f3d1', 'f6e4'],
  ['f3d1', 'best', -40, -40, 0.46, 0.46, 'f3d1', 'f6e4'],
];

const evaluation = (value: number | string) => typeof value === 'string'
  ? { evalKind: 'mate' as const, evalValue: Number(value.slice(1)), evalLabel: value }
  : { evalKind: 'cp' as const, evalValue: value, evalLabel: (value > 0 ? '+' : '') + (value / 100).toFixed(2) };

let position = Position.initial();
const moves: GameReviewMove[] = GAME.map(([move, classification, before, after, winBefore, winAfter, ...line], index) => {
  const fen = position.fen();
  const played = position.legalMoves().find((candidate) => position.toUci(candidate) === move)!;
  const san = position.toSan(played);
  position = position.play(played);
  return {
    ply: index + 1, san, move, fenBefore: fen, classification, winBefore, winAfter, accuracy: 80,
    // Black plays move 4 on the last tick.
    clockMs: index === 7 ? 0 : 300_000 - index * 1000,
    assessment: {
      fen, variant: 'standard', move, classification: 'ok', before: evaluation(before),
      after: { kind: 'evaluation', ...evaluation(after) },
      centipawnLoss: typeof before === 'number' && typeof after === 'number' ? before - after : null,
      bestMove: line[0]!, bestLine: line, depth: 16,
    },
  };
});
const FINAL = position.fen();
export const PGN = `[White "reviewer"]\n[Black "nadia"]\n[Result "1-0"]\n\n${moves.map((m, i) => (i % 2 ? '' : `${i / 2 + 1}. `) + m.san).join(' ')} 1-0\n`;

const player = (side: 0 | 1, accuracy: number, gameRating: number): GameReviewPlayer => ({
  rating: 1200, accuracy, gameRating, phases: { opening: accuracy, middlegame: null, endgame: null },
  summary: moves.reduce((all, m, i) => i % 2 === side ? { ...all, [m.classification]: all[m.classification] + 1 } : all, NONE),
});
export const REVIEW: GameReviewResponse = {
  gameId: GAME_ID, variant: 'standard', playerColor: 'white', result: '1-0', termination: 'resignation',
  moves, isPartial: false, totalPlayerMoves: moves.length, analyzedPlayerMoves: moves.length,
  summary: moves.reduce((all, m) => ({ ...all, [m.classification]: all[m.classification] + 1 }), NONE),
  players: { white: player(0, 71.5, 1150), black: player(1, 64, 950) },
  opening: { eco: 'C23', name: 'Bishop’s Opening', ply: 4 },
};

export const square = (page: Page, name: string): Locator => page.locator(`[data-square=${name}] .cb-piece`);

/** Open the finished game and run its review. Returns every request and socket command, as they happen. */
export async function openReview(page: Page, locale: 'en' | 'ar'): Promise<string[]> {
  const sent: string[] = [];
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    sent.push(`${route.request().method()} ${path}`);
    let body: unknown = {};
    if (path === '/v1/auth/refresh') body = SESSION;
    else if (path === '/v1/capabilities') body = { capabilities: { gameReview: true }, gameReviewVariants: ['standard'] };
    else if (path.endsWith('/export.pgn')) {
      await route.fulfill({ contentType: 'application/x-chess-pgn', body: PGN });
      return;
    } else if (path.endsWith('/review')) body = REVIEW;
    else if (path === `/v1/games/${GAME_ID}`) {
      body = { id: GAME_ID, whiteHandle: 'reviewer', whiteRating: 1200, blackHandle: 'nadia', blackRating: 1210, endedAt: '2026-01-01T00:00:00Z' };
    } else if (path === '/v1/seeks') body = [];
    await route.fulfill({ json: body });
  });
  await page.routeWebSocket('**/ws', (socket) => {
    socket.onMessage((data) => {
      const message = JSON.parse(String(data));
      if (message.t !== 'ping') sent.push(`ws ${message.t}`);
      if (message.t === 'join') socket.send(JSON.stringify({ t: 'joined', gameId: message.gameId, role: 'white',
        state: { ...makeFinishedState(FINAL), gameId: message.gameId, players: { white: SESSION.user.id, black: 'other-player' } } }));
      if (message.t === 'ping') socket.send(JSON.stringify({ t: 'pong', ts: message.ts, serverTs: Date.now() }));
    });
  });
  await page.addInitScript((chosen) => {
    localStorage.setItem('gambit-session', JSON.stringify({ userId: 'review-user', handle: 'reviewer' }));
    localStorage.setItem('rookzen_locale_v1', chosen);
  }, locale);
  await page.goto(`/game/${GAME_ID}`);
  await page.locator('#game-review-run').click();
  await expect(page.locator('#review-guide .rs')).toBeVisible();
  return sent;
}
