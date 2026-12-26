/** The free analysis board: moves, engine, positions and links, served entirely by mocks. */
import { expect, test, type Page } from '@playwright/test';
import { Position } from '@chess-platform/core';
import { openReview, PGN, REVIEW, square } from './review-page.js';

const SESSION = {
  user: { id: 'lab-user', handle: 'analyst', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'lab-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};

/** An engine that always likes the first legal moves. */
function engineAnswer(fen: string, multiPv: number) {
  const position = Position.fromFen(fen);
  const lines = position.legalMoves().slice(0, multiPv).map((move, i) => {
    const uci = position.toUci(move);
    return { multipv: i + 1, evaluation: { type: 'cp', value: 40 - 20 * i }, moves: [uci], depth: 16, nodes: 1000, timeMs: 10 };
  });
  return { fen, variant: 'standard', applied: { depth: 16, movetimeMs: 1000, multiPv }, lines };
}

async function openLab(page: Page, path = '/analysis', signedIn = true, studies: readonly Record<string, unknown>[] = []): Promise<string[]> {
  const asked: string[] = [];
  await page.route('**/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    let body: unknown = {};
    if (pathname === '/v1/auth/refresh') {
      if (!signedIn) { await route.fulfill({ status: 401, json: {} }); return; }
      body = SESSION;
    } else if (pathname === '/v1/analysis') {
      const { fen, multiPv } = route.request().postDataJSON() as { fen: string; multiPv?: number };
      asked.push(fen);
      body = engineAnswer(fen, multiPv ?? 3);
    } else if (pathname === '/v1/openings/explore') body = { moves: [], found: false, eco: null, name: null, matchedMoves: 0, outOfBook: true, continuations: [] };
    else if (pathname === '/v1/studies') body = { total: studies.length, items: studies };
    else if (pathname.endsWith('/export.pgn')) {
      await route.fulfill({ contentType: 'application/x-chess-pgn', body: '[Event "Kept"]\n[Result "*"]\n\n1. e4 e5 *' });
      return;
    }
    await route.fulfill({ json: body });
  });
  await page.addInitScript((known) => {
    localStorage.setItem('rookzen_locale_v1', 'en');
    if (known) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'lab-user', handle: 'analyst' }));
  }, signedIn);
  await page.goto(path);
  await expect(page.locator('#lab-board')).toBeVisible();
  return asked;
}

const play = async (page: Page, from: string, to: string) => {
  await page.locator(`#lab-board [data-square=${from}]`).click();
  await page.locator(`#lab-board [data-square=${to}]`).click();
};
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const current = (page: Page) => page.locator('.lab-move[aria-current]');

test('a position the engine refuses says what to check, not to try again', async ({ page }) => {
  await openLab(page);
  await page.route('**/v1/analysis', (route) => route.fulfill({
    status: 422, json: { error: { code: 'validation_failed', message: 'invalid FEN', details: { fen: 'invalid FEN' } } },
  }));
  await page.goto(`/analysis?fen=${encodeURIComponent('rnbqkbnr/pppppppp/8/8/8/Q7/PPPPPPPP/1NBQKBNR w Kkq - 0 1')}`);
  await expect(page.getByText('Check how many pieces and pawns each side has.')).toBeVisible();
});

test('where the server has Leela, the player chooses whom to ask, and the choice stays', async ({ page }) => {
  await openLab(page);
  const which = page.getByRole('combobox', { name: 'Which engine' });
  await expect(page.locator('.lab-lines li')).toHaveCount(3);
  await expect(which).toBeHidden();

  const asked: string[] = [];
  await page.route('**/v1/capabilities', (route) => route.fulfill({ json: { capabilities: { analysis: true, leela: true } } }));
  await page.route('**/v1/analysis', (route) => {
    const { fen, multiPv, engine } = route.request().postDataJSON() as { fen: string; multiPv: number; engine?: string };
    asked.push(engine ?? 'none named');
    return route.fulfill({ json: engineAnswer(fen, multiPv) });
  });
  await page.reload();
  await expect(which).toHaveValue('stockfish');
  await expect.poll(() => asked).toEqual(['none named']);
  await which.selectOption('leela');
  await expect.poll(() => asked).toEqual(['none named', 'leela']);
  for (const width of [1280, 795, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const [row, choices] = await Promise.all(['.lab-engine-head', '.lab-engine-choices'].map((part) => page.locator(part).boundingBox()));
    expect(choices!.x, `${width}`).toBeGreaterThanOrEqual(row!.x);
    expect(choices!.x + choices!.width, `${width}`).toBeLessThanOrEqual(row!.x + row!.width + 0.5);
  }
  await page.reload();
  await expect(which).toHaveValue('leela');
  await expect.poll(() => asked.at(-1)).toBe('leela');
});

test('moves, side lines, the engine and the keys all follow the board', async ({ page }) => {
  const asked = await openLab(page);
  await expect(page.locator('.lab-lines li')).toHaveCount(3);
  // A narrow panel must not squeeze the depth under the choices beside it.
  const wide = page.viewportSize()!;
  for (const width of [1280, 795, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const depth = page.locator('.lab-depth');
    await expect(depth).toContainText('Depth');
    expect(await depth.evaluate((e) => e.scrollWidth <= e.clientWidth), `depth fits at ${width}px`).toBe(true);
    const box = (await depth.boundingBox())!, choices = (await page.locator('.lab-engine-choices').boundingBox())!;
    expect(box.width, `depth has room at ${width}px`).toBeGreaterThanOrEqual(72);
    expect(box.x + box.width <= choices.x || box.y + box.height <= choices.y, `depth is clear of the choices at ${width}px`).toBe(true);
  }
  await page.setViewportSize(wide);
  await play(page, 'e2', 'e4');
  await expect(current(page)).toContainText('e4');
  await expect(square(page, 'e4')).toHaveCount(1);
  await expect.poll(() => asked.some((fen) => fen.startsWith('rnbqkbnr/pppppppp/8/8/4P3/'))).toBe(true);
  await expect(page.locator('.lab-main .eval-bar')).toBeVisible();

  await play(page, 'e7', 'e5');
  // The board was only clicked, so the arrow takes the move back instead of changing square.
  await page.keyboard.press('ArrowLeft');
  await play(page, 'c7', 'c5');
  await expect(page.locator('.lab-variation')).toContainText('c5');
  await button(page, 'Make this the main line').click();
  await expect(page.locator('.lab-variation')).toContainText('e5');
  await button(page, 'Delete this move and everything after it').click();
  await expect(page.locator('.lab-moves')).not.toContainText('c5');

  await button(page, 'Flip board').click();
  await expect(page.locator('#lab-board')).toHaveAttribute('data-orientation', 'black');
  await expect(page).toHaveURL(/flip=1/);
  await page.getByRole('switch', { name: 'Engine' }).click();
  await expect(page.locator('.lab-lines li')).toHaveCount(0);
  await expect(page.locator('.lab-main .eval-bar')).toBeHidden();
});

test('a pasted game, a pasted position and a set-up position open, and nonsense is refused', async ({ page }) => {
  await openLab(page);
  const dialog = page.locator('dialog.review-dialog');
  const paste = async (text: string) => {
    if (!await dialog.isVisible()) await button(page, 'New analysis').click();
    await dialog.locator('textarea').fill(text);
    await dialog.getByRole('button', { name: 'Load' }).click();
  };
  await paste('not a game');
  await expect(dialog).toContainText('not a PGN');
  await paste('1. e4 (1. d4 d5) e5 2. Nf3 *');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.lab-moves')).toContainText('Nf3');
  await expect(page.locator('.lab-variation')).toContainText('d5');

  await paste('8/8/8/4k3/8/8/4P3/4K3 w - - 0 1');
  await expect(square(page, 'e5')).toHaveCount(1);
  await expect(page).toHaveURL(/fen=/);
  await page.reload();
  await expect(square(page, 'e5')).toHaveCount(1);

  await button(page, 'Set up a position').click();
  await dialog.getByRole('button', { name: 'Clear' }).click();
  await dialog.getByRole('button', { name: 'Analyse this position' }).click();
  await expect(dialog).toContainText('cannot be played');
});

test('in practice the computer answers a move the opened game already had, and stepping back stays back', async ({ page }) => {
  await openLab(page);
  await button(page, 'New analysis').click();
  await page.locator('dialog.review-dialog textarea').fill('1. e4 e5 2. Nf3 Nc6 *');
  await page.locator('dialog.review-dialog').getByRole('button', { name: 'Load' }).click();
  await button(page, 'Play this position against the computer').click();
  await button(page, 'Hard').click();
  await play(page, 'e2', 'e4');
  await expect(page.locator('#lab-board [data-square=e4] .cb-piece')).toHaveCount(1);
  await expect(page.locator('.lab-variation')).toHaveCount(1);
  await button(page, 'Previous move').click();
  await expect(current(page)).toContainText('e4');
  await page.waitForTimeout(300);
  await expect(current(page)).toContainText('e4');
});

test('saved analyses open with the names of their game, and studies written by hand are left alone', async ({ page }) => {
  const study = { ownerId: 'lab-user', visibility: 'private', variant: 'standard', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
  await openLab(page, '/analysis', true, [
    { ...study, id: 's1', name: 'My analysis board', description: 'Ten chapters' },
    { ...study, id: 's2', name: 'Kept game', description: 'Analysis board\n{"White":"Morphy","Black":"Duke","Result":"1-0"}' },
  ]);
  await expect(page.locator('.lab-lines li')).toHaveCount(3);
  await button(page, 'New analysis').click();
  const dialog = page.locator('dialog.review-dialog');
  await dialog.getByText('Saved analyses').click();
  await expect(dialog.getByRole('button', { name: 'Delete' })).toHaveCount(1);
  await expect(dialog).not.toContainText('My analysis board');
  await dialog.getByRole('button', { name: 'Kept game' }).click();
  await expect(page.locator('.lab-said')).toContainText('Morphy – Duke');
});

test('the board works signed out, and says how to get the engine', async ({ page }) => {
  const asked = await openLab(page, '/analysis', false);
  await play(page, 'd2', 'd4');
  await expect(current(page)).toContainText('d4');
  await expect(page.getByRole('link', { name: 'Sign in to use the engine' })).toBeVisible();
  expect(asked).toEqual([]);
});

for (const [locale, width, opener] of [['en', 1500, '.rg-analyse'], ['ar', 375, '.rg-analyse'], ['en', 1500, '#game-analyse']] as const) {
  test(`the review hands its game over at the same move, ${locale} at ${width}px from ${opener}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openReview(page, locale);
    await page.locator('.rg-start').click();
    await page.locator('#game-review-moves button').nth(5).click();
    await page.locator(opener).click();
    await expect(page).toHaveURL(/\/analysis\?game=review-walk-game&ply=6/);
    await expect(current(page)).toContainText('Nf6');
    await expect(page.locator('.lab-moves [data-grade=blunder]')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.goBack();
    await expect(page.locator('#board')).toBeVisible();
  });
}

for (const width of [1280, 360]) {
  test(`a game from another site is found, opened from the player’s side and fully reviewed at ${width}px`, async ({ page }) => {
    await openLab(page);
    await page.setViewportSize({ width, height: 800 });
    await page.route('**/v1/capabilities', (route) => route.fulfill({ json: { capabilities: { analysis: true, gameReview: true }, gameReviewVariants: ['standard'] } }));
    const batches: unknown[] = [];
    await page.route('**/v1/analysis/review?*', (route) => {
      const batch = new URL(route.request().url()).searchParams.get('batch');
      batches.push([batch, route.request().postDataJSON()]);
      return batch === 'start' ? route.fulfill({ status: 202, json: { next: 'more', analyzed: 4, total: 9 } })
        : route.fulfill({ json: { ...REVIEW, playerColor: 'black' } });
    });
    const asked: string[] = [];
    await page.route('https://lichess.org/**', (route) => {
      const { pathname } = new URL(route.request().url());
      asked.push(pathname);
      if (pathname.endsWith('/nobody')) return route.fulfill({ status: 404, json: {} });
      return route.fulfill({ contentType: 'application/x-ndjson', body: `${JSON.stringify({ variant: 'standard', createdAt: 1, lastMoveAt: 1_760_000_000_000, pgn: PGN,
        players: { white: { user: { id: 'reviewer', name: 'reviewer' }, rating: 1500 }, black: { user: { id: 'nadia', name: 'Nadia' } } } })}\n` });
    });
    await page.reload();

    await button(page, 'Import a game from Chess.com or Lichess').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('combobox', { name: 'Site' }).selectOption('lichess');
    const name = dialog.getByRole('textbox', { name: 'Username there' });
    await expect(name).toBeFocused();
    await name.fill('nobody');
    await name.press('Enter');
    await expect(dialog.getByRole('status')).toHaveText('There is no account with this name there.');
    await name.fill('https://lichess.org/@/Nadia');
    await name.press('Enter');
    const row = dialog.getByRole('button', { name: /^Lost reviewer \(1500\) 5 moves/ });
    await expect(row).toBeVisible();
    expect(asked).toEqual(['/api/games/user/nobody', '/api/games/user/Nadia']);
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), 'nothing sticks out').toBe(true);
    await row.click();

    const board = page.locator('#lab-board .cb-board, #lab-board.cb-board').first();
    await expect(board).toHaveAttribute('data-orientation', 'black');
    await button(page, 'Game review').click();
    const guide = page.locator('.rg-panel');
    await expect(guide.locator('.rs')).toBeVisible();
    await expect(guide.locator('.rg-coach')).toContainText('You lost');
    expect(batches).toEqual(['start', 'more'].map((batch) => [batch, {
      variant: 'standard', moves: REVIEW.moves.map((move) => move.move), result: '1-0', playerColor: 'black',
    }]));
    await expect(button(page, 'Import a game from Chess.com or Lichess')).toBeHidden();
    await expect(page.locator('.lab-ask')).toBeHidden();

    // The guide, the keys and the move list all move the same board.
    await button(page, 'Start review').click();
    await expect(current(page)).toHaveText('Nc6');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(current(page)).toHaveText('Nf6');
    await expect(guide.locator('.rg-head')).toContainText('Blunder');
    await button(page, 'Retry').click();
    await expect(square(page, 'g8')).toBeVisible();
    // A wrong try is answered, and the board still takes the next one.
    await play(page, 'a7', 'a6');
    await expect(guide.locator('.rg-lab')).toContainText('Not the best here');
    await play(page, 'g7', 'g6');
    await expect(guide.locator('.rg-lab')).toContainText('Correct');
    await button(page, 'Done').click();
    await expect(square(page, 'f6')).toBeVisible();
    await page.locator('.lab-move', { hasText: 'Nd4' }).click();
    await expect(guide.locator('.rg-head')).toContainText('Great');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // The free board opens where the review stands, and the way back does not ask the engine again, even after a reload.
    await guide.getByRole('button', { name: 'Analyse this position freely' }).click();
    await expect(guide).toBeHidden();
    await expect(current(page)).toHaveText('Nd4');
    await page.reload();
    await expect(current(page)).toHaveText('Nd4');
    await button(page, 'Back to the review').click();
    await expect(guide.locator('.rs')).toBeVisible();
    expect(batches).toHaveLength(2);
    await button(page, 'Start review').click();
    await page.keyboard.press('Home');
    await expect(current(page)).toHaveText('e4');
    // A move of the player's own leaves the review for the free board.
    await play(page, 'e7', 'e6');
    await expect(guide).toBeHidden();
    await expect(current(page)).toContainText('e6');
    // The line survives a reload, and the review is still of the game that was played.
    await page.reload();
    await expect(current(page)).toContainText('e6');
    await expect(button(page, 'Back to the review')).toBeVisible();
    // Cutting the game itself leaves nothing of that review.
    await page.locator('.lab-move', { hasText: 'e5' }).click();
    await button(page, 'Delete this move and everything after it').click();
    await expect(button(page, 'Back to the review')).toBeHidden();
    await expect(button(page, 'Game review')).toBeVisible();
  });
}

test('a review of Crazyhouse hints at a piece to drop: the hand first, then the square', async ({ page }) => {
  await openLab(page);
  await page.route('**/v1/capabilities', (route) => route.fulfill({ json: { capabilities: { analysis: true, gameReview: true }, gameReviewVariants: ['standard', 'crazyhouse'] } }));
  const level = { evalKind: 'cp', evalValue: 0, evalLabel: '0.00' };
  let position = Position.initial('crazyhouse');
  const moves = ['e2e4', 'd7d5', 'e4d5', 'd8d5', 'h2h3'].map((move, index) => {
    const fen = position.fen(), blunder = index === 4;
    const played = position.legalMoves().find((legal) => position.toUci(legal) === move)!;
    const san = position.toSan(played);
    position = position.play(played);
    return {
      ply: index + 1, san, move, fenBefore: fen, classification: blunder ? 'blunder' : 'good', winBefore: 0.5, winAfter: blunder ? 0.1 : 0.5, accuracy: 80, clockMs: null,
      assessment: { fen, variant: 'crazyhouse', move, classification: 'ok', before: level, after: { kind: 'evaluation', ...level }, centipawnLoss: 0, bestMove: blunder ? 'P@e4' : move, bestLine: [blunder ? 'P@e4' : move], depth: 12 },
    };
  });
  await page.route('**/v1/analysis/review?*', (route) => route.fulfill({ json: { ...REVIEW, variant: 'crazyhouse', opening: null, moves, totalPlayerMoves: 5, analyzedPlayerMoves: 5 } }));
  await page.reload();
  await button(page, 'New analysis').click();
  const dialog = page.locator('dialog.review-dialog');
  await dialog.locator('textarea').fill(`[Variant "Crazyhouse"]\n[Result "1-0"]\n\n${moves.map(({ san }, i) => (i % 2 ? '' : `${i / 2 + 1}. `) + san).join(' ')} 1-0`);
  await dialog.getByRole('button', { name: 'Load' }).click();
  await button(page, 'Game review').click();
  await button(page, 'Start review').click();
  await page.keyboard.press('End');
  await button(page, 'Retry').click();
  const pawn = page.locator('#lab-board-pocket-white [data-drop="P@"]');
  await button(page, 'Hint').click();
  await expect(page.locator('.rg-lab')).toContainText('Drop a pawn from your hand.');
  await expect(pawn).toHaveClass(/pocket-hint/);
  await button(page, 'Hint').click();
  await expect(page.locator('.rg-lab')).toContainText('P@e4');
  await expect(page.locator('#lab-board .review-suggestion')).toBeVisible();
  // A pawn dragged to the wrong square goes back, and the click some browsers send after a drag does not pick it up again.
  const [from, to] = [(await pawn.boundingBox())!, (await page.locator('#lab-board [data-square=a4]').boundingBox())!];
  await page.mouse.move(from.x + 20, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(to.x + 20, to.y + 20, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('.rg-lab')).toContainText('Not the best here');
  // Chromium's mouse is pointer 1.
  await pawn.evaluate((slot) => slot.dispatchEvent(new PointerEvent('click', { bubbles: true, pointerId: 1, pointerType: 'mouse' })));
  await expect(pawn).toHaveAttribute('aria-pressed', 'false');
  await pawn.click();
  await page.locator('#lab-board [data-square=e4]').click();
  await expect(page.locator('.rg-lab')).toContainText('Correct');
  await expect(square(page, 'e4')).toBeVisible();
  await expect(pawn).not.toHaveClass(/pocket-hint/);
});
