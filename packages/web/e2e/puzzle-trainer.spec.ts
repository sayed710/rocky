/** Rated puzzles, served entirely by mocks. */
import { expect, test, type Page } from '@playwright/test';

const SESSION = {
  user: { id: 'solver', handle: 'solver', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'puzzle-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
/** Black develops, White answers, Black develops again. */
const LONG = { id: 'long', fen: 'rnbqkb1r/pppp1ppp/5n2/4p3/2B1P3/8/PPPP1PPP/RNBQK1NR b KQkq - 3 3', line: ['b8c6', 'd2d3', 'f8c5'], rating: 1240, themes: ['advantage'] };
/** Either rook mates on the back rank. */
const MATE = { id: 'mate', fen: '6k1/5ppp/8/8/8/8/8/RR4K1 w - - 0 1', line: ['a1a8'], rating: 900, themes: ['mateIn1'] };
const PLAYER = { rating: 1200, provisional: true, played: 0, solved: 0, streak: 0, bestStreak: 0, recent: [] };

interface Mocks { readonly signedIn?: boolean; readonly locale?: 'en' | 'ar'; readonly answer?: readonly number[]; readonly next?: number; readonly counted?: object; readonly slow?: boolean }

async function open(page: Page, puzzles: readonly object[], { signedIn = true, locale = 'en', answer = [], next = 200, counted, slow }: Mocks = {}): Promise<string[]> {
  const sent: string[] = [];
  let asked = 0, answers = 0, player = PLAYER as typeof PLAYER & { recent: object[] };
  await page.route('**/v1/**', async (route) => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (pathname === '/v1/auth/refresh') { await route.fulfill(signedIn ? { json: SESSION } : { status: 401, json: {} }); return; }
    if (pathname === '/v1/me/puzzles/next') {
      sent.push(`next ${JSON.stringify(request.postDataJSON())}`);
      const puzzle = puzzles[Math.min(asked++, puzzles.length - 1)];
      if (slow) await new Promise((done) => { setTimeout(done, 600); });
      await route.fulfill(asked === 1 && next !== 200 ? { status: next, json: {} } : { json: { puzzle, player } });
      return;
    }
    if (pathname === '/v1/me/puzzles') { await route.fulfill({ json: { ...player, recent: counted ? [counted] : [] } }); return; }
    if (pathname.endsWith('/answer')) {
      const id = pathname.split('/').at(-2)!, { solved } = request.postDataJSON() as { solved: boolean };
      sent.push(`${id} ${solved}`);
      const status = answer[Math.min(answers++, answer.length - 1)] ?? 200;
      if (status !== 200) { await route.fulfill({ status, json: {} }); return; }
      const change = solved ? 150 : -120, rating = player.rating + change;
      player = {
        ...player, rating, played: player.played + 1, solved: player.solved + Number(solved), streak: solved ? player.streak + 1 : 0,
        recent: [{ id, solved, rating, change }, ...player.recent],
      };
      await route.fulfill({ json: { change, player } });
      return;
    }
    await route.fulfill({ json: {} });
  });
  await page.addInitScript(([known, language]) => {
    localStorage.setItem('rookzen_locale_v1', language as string);
    if (known) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'solver', handle: 'solver' }));
  }, [signedIn, locale] as const);
  await page.goto('/puzzles');
  return sent;
}

const board = (page: Page) => page.locator('#puzzle-board');
const play = async (page: Page, from: string, to: string) => {
  await board(page).locator(`[data-square=${from}]`).click();
  await board(page).locator(`[data-square=${to}]`).click();
};
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const said = (page: Page) => page.locator('.learn-said');
const choice = (page: Page, name: string) => page.locator('.puzzle-choices').getByLabel(name);
const figures = (page: Page) => page.locator('.learn-counts');

test('a puzzle is played to its end from the solver’s side, rated once, and followed by another', async ({ page }) => {
  const sent = await open(page, [LONG, MATE]);
  await expect(page).toHaveTitle(/^Puzzles/);
  await expect(board(page)).toHaveAttribute('data-orientation', 'black');
  await expect(said(page)).toContainText('Find the best move for Black.');
  await expect(figures(page)).toContainText('1200?');
  await play(page, 'b8', 'c6');
  await expect(said(page)).toContainText('What comes next?');
  await expect(board(page).locator('[data-square=d3] .cb-piece')).toBeVisible();
  await play(page, 'f8', 'c5');
  await expect(said(page)).toContainText('Solved');
  await expect(said(page)).toContainText('+150');
  await expect(said(page)).toContainText('This puzzle is rated 1240.');
  await expect(figures(page)).toContainText('1350?');
  await expect(figures(page)).toContainText('1/1');
  await expect(page.locator('.puzzle-recent li')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Analyse', exact: true })).toHaveAttribute('href', /^\/analysis\?/);
  await page.locator('.rg-line').getByRole('button', { name: 'd3' }).click();
  await expect(board(page).locator('[data-square=f8] .cb-piece')).toBeVisible();

  await button(page, 'Next puzzle').click();
  await expect(board(page)).toHaveAttribute('data-orientation', 'white');
  await expect(said(page)).toContainText('Find the best move for White.');
  expect(sent).toEqual(['next {"difficulty":"normal"}', 'long true', 'next {"difficulty":"normal"}']);
});

test('a wrong move counts once, and the puzzle can still be finished', async ({ page }) => {
  const sent = await open(page, [LONG]);
  await play(page, 'd7', 'd6');
  await expect(said(page)).toContainText('d6⁩ is not the move. Try again.');
  await expect(said(page)).toContainText('−120');
  await play(page, 'd7', 'd6');
  await play(page, 'b8', 'c6');
  await expect(said(page)).toContainText('What comes next?');
  await play(page, 'f8', 'c5');
  await expect(said(page)).toContainText('Missed this time');
  expect(sent.slice(1)).toEqual(['long false']);
});

test('a hint points at the piece, the solution plays itself, and both count as missed', async ({ page }) => {
  const sent = await open(page, [LONG]);
  await button(page, 'Hint').click();
  await expect(said(page)).toContainText('Move the piece on');
  await expect(button(page, 'Hint')).toBeDisabled();
  await button(page, 'Show the solution').click();
  await expect(said(page)).toContainText('Missed this time');
  await expect(board(page).locator('[data-square=c5] .cb-piece')).toBeVisible();
  await expect(button(page, 'Next puzzle')).toBeFocused();
  expect(sent.slice(1)).toEqual(['long false']);
});

test('another way to give mate solves it too', async ({ page }) => {
  const sent = await open(page, [MATE]);
  await play(page, 'b1', 'b8');
  await expect(said(page)).toContainText('Solved');
  await expect(board(page).locator('[data-square=b8] .cb-piece')).toBeVisible();
  expect(sent.slice(1)).toEqual(['mate true']);
});

test('the theme and the difficulty are asked for and remembered', async ({ page }) => {
  const sent = await open(page, [LONG, MATE]);
  await expect(said(page)).toContainText('Black');
  await choice(page, 'Theme').selectOption('mateIn1');
  await expect(said(page)).toContainText('White');
  await choice(page, 'Difficulty').selectOption('harder');
  await expect.poll(() => sent.at(-1)).toBe('next {"theme":"mateIn1","difficulty":"harder"}');
  await page.reload();
  await expect(choice(page, 'Theme')).toHaveValue('mateIn1');
  await expect(choice(page, 'Difficulty')).toHaveValue('harder');
});

test('a puzzle that does not load can be asked for again', async ({ page }) => {
  await open(page, [MATE], { next: 503 });
  await expect(said(page)).toContainText('The puzzle did not load.');
  await button(page, 'Try again').click();
  await expect(said(page)).toContainText('Find the best move for White.');
});

test('an answer that is not saved can be sent again, and Next sends it before asking for another', async ({ page }) => {
  const sent = await open(page, [MATE, LONG], { answer: [500, 500, 200] });
  await play(page, 'a1', 'a8');
  await expect(said(page)).toContainText('The result was not saved');
  await button(page, 'Next puzzle').click();
  await expect.poll(() => sent.length).toBe(3);
  await expect(said(page)).toContainText('The result was not saved');
  await expect(board(page)).toHaveAttribute('data-orientation', 'white');
  await button(page, 'Save the result').click();
  await expect(said(page)).toContainText('+150');
  await expect(said(page)).not.toContainText('not saved');
  await expect(button(page, 'Next puzzle')).toBeFocused();
  await button(page, 'Next puzzle').click();
  await expect(board(page)).toHaveAttribute('data-orientation', 'black');
  expect(sent.slice(1)).toEqual(['mate true', 'mate true', 'mate true', 'next {"difficulty":"normal"}']);
});

test('an answer that already counted shows what it was worth, and a puzzle no longer held says so', async ({ page }) => {
  await open(page, [MATE], { answer: [409], counted: { id: 'mate', solved: true, rating: 1290, change: 90 } });
  await play(page, 'a1', 'a8');
  await expect(said(page)).toContainText('+90');
  await page.unrouteAll();
  await open(page, [MATE], { answer: [409] });
  await play(page, 'a1', 'a8');
  await expect(said(page)).toContainText('this one was not rated');
});

test('only the latest choice is shown, and what was asked before it is not lost', async ({ page }) => {
  const sent = await open(page, [LONG, MATE], { slow: true });
  await choice(page, 'Difficulty').selectOption('harder');
  await choice(page, 'Difficulty').selectOption('easier');
  await choice(page, 'Difficulty').selectOption('harder');
  await expect(said(page)).toContainText('Find the best move for White.');
  expect(sent).toEqual(['next {"difficulty":"normal"}', 'next {"difficulty":"harder"}']);
});

test('without an account the page says what it is for, and the library needs none', async ({ page }) => {
  const sent = await open(page, [], { signedIn: false });
  await expect(said(page)).toContainText('Sign in, or play as a guest');
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '#auth');
  expect(sent).toEqual([]);
  await page.getByRole('link', { name: 'Practise without a rating' }).click();
  await expect(page).toHaveURL(/\/puzzles\/library$/);
  await expect(page.locator('#puzzle-page')).toBeVisible();
});

test('signing out takes the puzzle and the figures away', async ({ page }) => {
  await open(page, [LONG]);
  await expect(board(page).locator('[data-square=c4] .cb-piece')).toBeVisible();
  await page.locator('#auth-logout').click();
  await expect(said(page)).toContainText('Sign in, or play as a guest');
  await expect(board(page).locator('[data-square=c4] .cb-piece')).toHaveCount(0);
  await expect(figures(page)).toBeHidden();
});

test('the menu leads to the rated puzzles and to the library', async ({ page }) => {
  await open(page, [MATE]);
  const menu = page.getByRole('button', { name: 'Menu: Learn', exact: true });
  await menu.click();
  await button(page, 'Puzzle library').click();
  await expect(page).toHaveURL(/\/puzzles\/library$/);
  await menu.click();
  await button(page, 'Puzzles at your level').click();
  await expect(page).toHaveURL(/\/puzzles$/);
});

test('it reads in Arabic, right to left', async ({ page }) => {
  await open(page, [MATE], { locale: 'ar' });
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'ألغاز على مستواك' })).toBeVisible();
  await play(page, 'a1', 'a8');
  await expect(said(page)).toContainText('أحسنت');
  await expect(figures(page)).toContainText('1350?');
});
