/** Practice on the player's own mistakes, served entirely by mocks. */
import { expect, test, type Page } from '@playwright/test';

const SESSION = {
  user: { id: 'learner', handle: 'learner', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'learn-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
const GAME = '0199aaaa-0000-7000-8000-000000000009';
/** White missed mate on f7. */
const MATE = {
  id: '0199aaaa-0000-7000-8000-000000000001', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
  played: 'a2a3', accepted: ['f3f7'], line: ['f3f7'], grade: 'missed_win', ply: 7, box: 0, gameId: GAME,
};
/** Black grabbed a pawn instead of developing, in a game from another site. */
const GRAB = {
  id: '0199aaaa-0000-7000-8000-000000000002', fen: 'rnbqkb1r/pppp1ppp/5n2/4p3/2B1P3/8/PPPP1PPP/RNBQK1NR b KQkq - 3 3',
  played: 'f6e4', accepted: ['b8c6'], line: ['b8c6', 'd2d3', 'f8c5'], grade: 'mistake', ply: 6, box: 1, gameId: null,
};
const DONE = { cards: [], due: 0, learning: 2, memorised: 1, nextAt: new Date(Date.now() + 86_400_000).toISOString() };

async function open(page: Page, cards: readonly object[], options: { signedIn?: boolean; good?: readonly string[]; live?: boolean } = {}): Promise<string[]> {
  const { signedIn = true, good = [], live } = options;
  const said: string[] = [];
  let asked = 0;
  await page.route('**/v1/**', async (route) => {
    const request = route.request(), { pathname } = new URL(request.url());
    let body: unknown = {};
    if (pathname === '/v1/auth/refresh') {
      if (!signedIn) { await route.fulfill({ status: 401, json: {} }); return; }
      body = SESSION;
    } else if (pathname === '/v1/me/mistakes') {
      if (live) { await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'no', details: { reason: 'active_human_game' } } } }); return; }
      body = asked++ === 0 ? { cards, due: cards.length, learning: cards.length, memorised: 0, nextAt: null } : DONE;
    } else if (pathname.startsWith('/v1/me/mistakes/')) {
      const [id, action] = pathname.split('/').slice(4);
      said.push(`${id!.slice(-1)} ${action ? JSON.stringify(request.postDataJSON().right) : request.method()}`);
      if (request.method() === 'DELETE') { await route.fulfill({ status: 204 }); return; }
      const right = request.postDataJSON().right as boolean;
      body = { box: right ? 1 : 0, dueAt: new Date(Date.now() + (right ? 3 * 86_400_000 : 600_000)).toISOString() };
    } else if (pathname === '/v1/analysis') {
      // The position is level for whoever is to move, and a move that is not good hands over a queen.
      const { fen } = request.postDataJSON() as { fen: string };
      const value = cards.some((card) => (card as { fen: string }).fen === fen) || good.some((start) => fen.startsWith(start)) ? 0 : 900;
      body = { fen, variant: 'standard', applied: {}, lines: [{ multipv: 1, evaluation: { type: 'cp', value }, moves: ['a7a6'], depth: 12, nodes: 1, timeMs: 1 }] };
    }
    await route.fulfill({ json: body });
  });
  await page.addInitScript((known) => {
    localStorage.setItem('rookzen_locale_v1', 'en');
    if (known) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'learner', handle: 'learner' }));
  }, signedIn);
  await page.goto('/mistakes');
  return said;
}

const board = (page: Page) => page.locator('#learn-board');
const play = async (page: Page, from: string, to: string) => {
  await board(page).locator(`[data-square=${from}]`).click();
  await board(page).locator(`[data-square=${to}]`).click();
};
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const said = (page: Page) => page.locator('.learn-said');

test('each mistake is asked from the player’s side, and the first try decides when it returns', async ({ page }) => {
  const sent = await open(page, [MATE, GRAB]);
  await expect(page).toHaveTitle(/Learn from your mistakes/);
  await expect(said(page)).toContainText('4.a3');
  await expect(said(page)).toContainText('Find a better move for White.');
  await expect(page.getByRole('link', { name: 'See it in the game' })).toHaveAttribute('href', `/analysis?game=${GAME}&ply=7`);
  await play(page, 'f3', 'f7');
  await expect(said(page)).toContainText('It comes back in 3 days.');
  await expect(page.locator('.learn-solution')).toContainText('This move is checkmate.');

  await button(page, 'Next').click();
  await expect(board(page)).toHaveAttribute('data-orientation', 'black');
  await expect(page.getByRole('link', { name: 'See it in the game' })).toBeHidden();
  await play(page, 'f6', 'e4');
  await expect(said(page)).toContainText('is what you played in the game');
  await play(page, 'd7', 'd6');
  await expect(said(page)).toContainText('is not the move here');
  await play(page, 'b8', 'c6');
  await expect(said(page)).toContainText('It comes back in 10 minutes.');
  expect(sent).toEqual(['1 true', '2 false']);

  await page.locator('.rg-line').getByRole('button', { name: 'Bc5' }).click();
  await expect(board(page).locator('[data-square=c5] .cb-piece')).toBeVisible();
  await button(page, 'Next').click();
  await expect(said(page)).toContainText('Nothing left for now. The next one comes back in 1 day.');
});

test('a move the review did not list but that is as good solves it', async ({ page }) => {
  const sent = await open(page, [GRAB], { good: ['rnbqk2r/ppppbppp/5n2'] });
  await play(page, 'f8', 'e7');
  await expect(said(page)).toContainText('works too');
  expect(sent).toEqual(['2 true']);
});

test('a move that forces a draw is measured as a draw', async ({ page }) => {
  // The engine calls the position level, so a stalemate keeps it.
  const sent = await open(page, [{ ...MATE, fen: '7k/8/6K1/8/8/8/8/5Q2 w - - 0 60', played: 'f1a1', accepted: ['f1f8'], line: ['f1f8'], gameId: null }]);
  await play(page, 'f1', 'f7');
  await expect(said(page)).toContainText('works too');
  expect(sent).toEqual(['1 true']);
});

test('a move the engine could not check does not count, and can be played again', async ({ page }) => {
  const sent = await open(page, [GRAB], { good: ['rnbqk2r/ppppbppp/5n2'] });
  let refused = false;
  await page.route('**/v1/analysis', (route) => {
    if (refused) return route.fallback();
    refused = true;
    return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'no', details: { reason: 'active_human_game' } } } });
  });
  await play(page, 'f8', 'e7');
  await expect(said(page)).toContainText('cannot be checked while you have a live game');
  expect(sent).toEqual([]);
  await play(page, 'f8', 'e7');
  await expect(said(page)).toContainText('works too');
  expect(sent).toEqual(['2 true']);
});

test('a hint points at the piece, the move can be shown, and both count as not known', async ({ page }) => {
  const sent = await open(page, [GRAB]);
  await button(page, 'Hint').click();
  await expect(said(page)).toContainText('Move the piece on');
  await expect(button(page, 'Hint')).toBeDisabled();
  await button(page, 'Show the move').click();
  await expect(said(page)).toContainText('is the move.');
  await expect(button(page, 'Next')).toBeFocused();
  expect(sent).toEqual(['2 false']);
});

test('a mistake can be dropped for good', async ({ page }) => {
  const sent = await open(page, [MATE, GRAB]);
  await button(page, 'Stop asking this').click();
  await expect(said(page)).toContainText('3...Nxe4');
  expect(sent).toEqual(['1 DELETE']);
});

test('the Learn menu leads here, to the analysis board and to importing', async ({ page }) => {
  await open(page, []);
  await page.goto('/leaderboard');
  await page.getByRole('button', { name: 'Menu: Learn' }).click();
  for (const name of ['Analysis board', 'Import a game']) await expect(page.locator('#shortcuts-courses').getByRole('button', { name })).toBeVisible();
  await page.locator('#shortcuts-courses').getByRole('button', { name: 'Learn from your mistakes' }).click();
  await expect(page).toHaveURL(/\/mistakes$/);
  await expect(page.getByRole('heading', { name: 'Learn from your mistakes' })).toBeVisible();
});

test('without an account the page says what it is for and leads to the sign-in card', async ({ page }) => {
  await open(page, [], { signedIn: false });
  await expect(said(page)).toContainText('Sign in, and every game you review leaves its mistakes here');
  await expect(page.locator('#auth')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '#auth');
});

test('somebody with no mistakes yet is told where they come from', async ({ page }) => {
  await open(page, []);
  await expect(said(page)).toContainText('No mistakes yet');
});

test('signing out takes the position and the totals away', async ({ page }) => {
  await open(page, [GRAB]);
  await expect(board(page).locator('[data-square=c4] .cb-piece')).toBeVisible();
  await page.locator('#auth-logout').click();
  await expect(page.locator('.learn-said')).toContainText('Sign in');
  await expect(board(page).locator('[data-square=c4] .cb-piece')).toHaveCount(0);
  await expect(page.locator('.learn-counts')).toBeHidden();
});

test('during a live game the page says why it waits', async ({ page }) => {
  await open(page, [GRAB], { live: true });
  await expect(page.locator('.learn-said')).toContainText('until your live game is over');
  await expect(button(page, 'Try again')).toBeVisible();
});
