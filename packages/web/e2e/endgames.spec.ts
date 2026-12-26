/** Endgames played against a mocked tablebase, and its verdict on the analysis page. */
import { expect, test, type Page } from '@playwright/test';
import { Position } from '@chess-platform/core';

const TABLEBASE = 'https://tablebase.lichess.ovh/standard?**';
/** Knows which moves are good for whom; everything else White plays gives the goal away. */
async function tablebase(page: Page, goal: 'win' | 'draw', good: readonly string[]): Promise<string[]> {
  const asked: string[] = [];
  await page.route(TABLEBASE, (route) => {
    const fen = new URL(route.request().url()).searchParams.get('fen')!;
    asked.push(fen);
    const position = Position.fromFen(fen), white = position.turn === 'w';
    const category = (uci: string): string => {
      const kept = good.includes(uci);
      if (goal === 'draw') return kept ? 'draw' : 'win';
      return white ? (kept ? 'loss' : 'draw') : 'win';
    };
    const moves = position.legalMoves().map((move) => ({ uci: position.toUci(move), san: position.toSan(move) }))
      .map((move) => ({ ...move, category: category(move.uci), dtm: goal === 'win' ? 4 : null }))
      .sort((a, b) => Number(good.includes(b.uci)) - Number(good.includes(a.uci)));
    return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { category: goal === 'draw' ? 'draw' : white ? 'win' : 'loss', dtm: goal === 'win' ? 5 : null, moves } });
  });
  return asked;
}
async function start(page: Page, locale = 'en', live = false): Promise<void> {
  await page.route('**/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/auth/refresh') {
      await route.fulfill({ json: {
        user: { id: 'learner', handle: 'learner', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
        tokens: { accessToken: 'learn-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
      } });
    } else if (pathname === '/v1/analysis' && live) {
      await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'no', details: { reason: 'active_human_game' } } } });
    } else if (pathname === '/v1/analysis') {
      const { fen } = route.request().postDataJSON() as { fen: string };
      await route.fulfill({ json: { fen, variant: 'standard', applied: {}, lines: [{ multipv: 1, evaluation: { type: 'cp', value: 500 }, moves: ['f7f8r'], depth: 12, nodes: 1, timeMs: 1 }] } });
    } else await route.fulfill({ json: {} });
  });
  await page.addInitScript((chosen) => {
    localStorage.setItem('rookzen_locale_v1', chosen);
    localStorage.setItem('gambit-session', JSON.stringify({ userId: 'learner', handle: 'learner' }));
  }, locale);
}
const board = (page: Page) => page.locator('#endgame-board');
const play = async (page: Page, from: string, to: string) => {
  await board(page).locator(`[data-square=${from}]`).click();
  await board(page).locator(`[data-square=${to}]`).click();
};
const said = (page: Page) => page.locator('.learn-said');

test('a move that gives the win away is explained and taken back', async ({ page }) => {
  await tablebase(page, 'win', ['f7f8r', 'h7h6']);
  await start(page);
  await page.goto('/endgames/underpromotion');
  await expect(page.locator('#endgame-title')).toHaveText('Promote with care');

  await play(page, 'f7', 'f8');
  await page.locator('[data-promotion-role=q]').first().click();
  await expect(said(page)).toContainText('stalemate');
  // What was already said follows the language too.
  await page.locator('#open-settings').click();
  await page.locator('#locale-select').selectOption('ar');
  await expect(said(page)).toContainText('خنق');
  await page.locator('#locale-select').selectOption('en');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Take it back' }).click();
  await play(page, 'f7', 'f8');
  await page.locator('[data-promotion-role=r]').first().click();
  await expect(said(page)).toContainText('Won');
  await expect(said(page)).toContainText('Play it again to do it alone');

  await page.getByRole('link', { name: 'All endgames' }).click();
  await expect(page).toHaveURL(/\/endgames$/);
  await expect(page.locator('.endgame-card', { hasText: 'Promote with care' })).toContainText('Solved with help');
  await expect(page.locator('.endgame-start')).toContainText('1/67');
});

test('a draw is held until nobody can win, and counts as solved alone', async ({ page }) => {
  await tablebase(page, 'draw', ['c5d4', 'h5h4', 'd4e3', 'h4h3', 'e3f2', 'h3h2', 'f2g2', 'h2h1q', 'g2h1']);
  await start(page);
  await page.goto('/endgames/square');
  for (const [from, to, left] of [['c5', 'd4', 11], ['d4', 'e3', 10], ['e3', 'f2', 9], ['f2', 'g2', 8]] as const) {
    await play(page, from, to);
    await expect(said(page)).toContainText(`${left} to go`);
    await expect(page.locator('.rg-line button')).toHaveCount(2 * (12 - left));
  }
  await play(page, 'g2', 'h1');
  await expect(said(page)).toContainText('Held');
  await expect(said(page)).toContainText('Done without help');
  await page.getByRole('link', { name: 'Next endgame' }).click();
  await expect(page.locator('#endgame-title')).toHaveText('Key squares');
});

test('a hint asked for before the tablebase answers is given when it does', async ({ page }) => {
  await tablebase(page, 'draw', ['c5d4']);
  let release = (): void => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route(TABLEBASE, async (route) => { await held; await route.fallback(); });
  await start(page);
  await page.goto('/endgames/square');
  await page.getByRole('button', { name: 'Hint' }).click();
  await expect(said(page)).toContainText('Asking the endgame tablebase');
  release();
  await expect(said(page)).toContainText('Move the piece on');
  await expect(said(page)).toContainText('c5');
});

test('a tablebase that is asked too fast is asked once more', async ({ page }) => {
  await tablebase(page, 'draw', ['c5d4']);
  let refused = 0;
  await page.route(TABLEBASE, (route) => (refused++ ? route.fallback() : route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*' } })));
  await start(page);
  await page.goto('/endgames/square');
  await page.getByRole('button', { name: 'Hint' }).click();
  await expect(said(page)).toContainText('Move the piece on');
});

test('without the tablebase the page says so and can ask again', async ({ page }) => {
  await page.route(TABLEBASE, (route) => route.abort());
  await start(page, 'ar');
  await page.goto('/endgames/square');
  await expect(said(page)).toContainText('لم تُجب قاعدة بيانات النهايات');
  await page.unroute(TABLEBASE);
  await tablebase(page, 'draw', ['c5d4', 'h5h4']);
  await page.getByRole('button', { name: 'حاول مرة أخرى' }).click();
  await play(page, 'c5', 'd4');
  await expect(said(page)).toContainText('تعادل: بقي 11');
});

test('the list fits every width, and an unknown endgame is not found', async ({ page }) => {
  await start(page, 'ar');
  for (const width of [360, 820, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/endgames');
    await expect(page.locator('.endgame-card')).toHaveCount(67);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }
  await page.goto('/endgames/nothing');
  await expect(page.locator('#endgame-page')).toBeHidden();
});

const PROMOTE = `/analysis?fen=${encodeURIComponent('8/5P1k/5K2/8/8/8/8/8 w - - 0 1')}`;
test('the analysis page gives the exact result of an endgame and plays its moves', async ({ page }) => {
  await tablebase(page, 'win', ['f7f8r']);
  await start(page);
  await page.goto(PROMOTE);
  const row = page.locator('.lab-book');
  await expect(row).toContainText('Tablebase: White wins, mate in 3');
  await expect(row.getByRole('button').first()).toHaveText('f8=R M3');
  await expect(row.getByRole('button').nth(1)).toContainText('½');
  await row.getByRole('button').first().click();
  await expect(page.locator('.lab-moves')).toContainText('f8=R');
});

test('during a live game the analysis page does not ask the tablebase', async ({ page }) => {
  const asked = await tablebase(page, 'win', ['f7f8r']);
  await start(page, 'en', true);
  await page.goto(PROMOTE);
  await expect(page.getByText('Off while you have a live game')).toBeVisible();
  await expect(page.locator('.lab-book').getByRole('button')).toHaveCount(0);
  expect(asked).toEqual([]);
});
