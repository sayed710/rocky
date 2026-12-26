/** The puzzle run, the themes and the puzzles missed (ADR-0197): the shipped library, and a mocked API. */
import { readFileSync } from 'node:fs';
import { Position } from '@chess-platform/core';
import { expect, test, type Page } from '@playwright/test';
import { motifs, puzzlesOf, type Puzzle } from '../src/app/puzzle-library.js';
import { runOf } from '../src/app/puzzle-streak.js';

const ROWS = JSON.parse(readFileSync(new URL('../public/training-v1.json', import.meta.url), 'utf8')) as Puzzle[];
const RUN = runOf(ROWS, 'abc');
const SESSION = {
  user: { id: 'solver', handle: 'solver', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'puzzle-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
const THEMES = {
  played: 40, solved: 26, performance: 1310, missed: [RUN[3]![0], RUN[4]![0]],
  themes: [['fork', 9, 8, 1620], ['pin', 8, 3, 1080], ['skewer', 3, 1, 1190], ['backRankMate', 6, 6, 1705], ['endgame', 12, 2, 900], ['long', 20, 2, 800], ['zugzwang', 2, 0, 700]]
    .map(([theme, played, solved, performance]) => ({ theme, played, solved, performance })),
  history: [['2026-10-01T10:00:00Z', 1200], ['2026-11-01T10:00:00Z', 1340], ['2026-12-01T10:00:00Z', 1290]].map(([at, rating]) => ({ at, rating })),
};

interface Mocks { readonly signedIn?: boolean; readonly locale?: 'en' | 'ar'; readonly themes?: object; readonly status?: number }
async function open(page: Page, path: string, { signedIn = false, locale = 'en', themes = THEMES, status = 200 }: Mocks = {}): Promise<string[]> {
  const asked: string[] = [];
  await page.route('**/v1/**', async (route) => {
    const { pathname, search } = new URL(route.request().url());
    if (pathname === '/v1/auth/refresh') { await route.fulfill(signedIn ? { json: SESSION } : { status: 401, json: {} }); return; }
    if (pathname === '/v1/me/puzzles/themes') { asked.push(search); await route.fulfill({ status, json: themes }); return; }
    if (pathname === '/v1/me/puzzles') { await route.fulfill({ json: { rating: 1500, provisional: false, played: 40, solved: 26, streak: 0, bestStreak: 4, recent: [] } }); return; }
    await route.fulfill({ json: {} });
  });
  await page.addInitScript(([known, language]) => {
    if (!localStorage.getItem('rookzen_locale_v1')) localStorage.setItem('rookzen_locale_v1', language as string);
    if (known) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'solver', handle: 'solver' }));
  }, [signedIn, locale] as const);
  await page.goto(path);
  return asked;
}

const board = (page: Page) => page.locator('#puzzle-set-board');
const said = (page: Page) => page.locator('#puzzle-set .learn-said');
const figures = (page: Page) => page.locator('#puzzle-set .learn-counts');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function move(page: Page, uci: string): Promise<void> {
  await board(page).locator(`[data-square=${uci.slice(0, 2)}]`).click();
  await board(page).locator(`[data-square=${uci.slice(2, 4)}]`).click();
  const role = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' }[uci[4] ?? ''];
  if (role) await page.getByRole('button', { name: new RegExp(role) }).click();
}
/** Play the player's own moves; the other side answers by itself. */
async function solve(page: Page, [, , line]: Puzzle): Promise<void> {
  for (let i = 0; i < line.length; i += 2) {
    await expect(said(page)).toContainText(i ? 'What comes next?' : 'Find the best move');
    await move(page, line[i]!);
  }
}
/** A legal move of another piece than the one that solves it. */
function wrongMove([, fen, line]: Puzzle): string {
  const position = Position.fromFen(fen);
  const wrong = position.legalMoves().find((one) => {
    const uci = position.toUci(one);
    return uci.length === 4 && uci.slice(0, 2) !== line[0]!.slice(0, 2) && !position.play(one).status().over;
  })!;
  return position.toUci(wrong);
}

test('a run goes on by itself, survives a reload, allows one skip, and ends at the first mistake', async ({ page }) => {
  await open(page, '/puzzles/streak?run=abc&beat=1');
  await expect(page).toHaveTitle(/^Puzzle streak/);
  await expect(said(page)).toContainText('the first mistake ends the run');
  await expect(figures(page)).toContainText('Your friend');
  await solve(page, RUN[0]!);
  await expect(said(page)).toContainText('Puzzle 2');
  await solve(page, RUN[1]!);
  await expect(said(page)).toContainText('Puzzle 3');
  await page.reload();
  await expect(said(page)).toContainText('Puzzle 3');
  await button(page, 'Skip this one').click();
  await expect(said(page)).toContainText('Puzzle 4');
  await expect(button(page, 'Skip this one')).toBeDisabled();
  await move(page, wrongMove(RUN[3]!));
  await expect(said(page)).toContainText('You solved 2 in a row');
  await expect(said(page)).toContainText('was not the move');
  await expect(said(page)).toContainText('A new best!');
  await expect(said(page)).toContainText('You beat your friend’s 1.');
  await expect(page.locator('.puzzle-ladder li')).toHaveCount(4);
  await expect(page.locator('.puzzle-ladder .is-skipped')).toHaveCount(1);
  await expect(page.locator('.learn-solution .rg-line button')).toHaveCount(RUN[3]![2].length);
  await expect(page).toHaveURL(/\/puzzles\/streak$/);
  await button(page, 'New run').click();
  await expect(said(page)).toContainText('Puzzle 1');
  await expect(figures(page).locator('div').nth(1)).toContainText('2');
});

test('a run is sent to a friend as a link to the same puzzles', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, '/puzzles/streak?run=abc');
  await solve(page, RUN[0]!);
  await expect(said(page)).toContainText('Puzzle 2');
  await button(page, 'Give up').click();
  await expect(said(page)).toContainText('You solved 1 in a row');
  await expect(said(page)).toContainText('A new best!');
  await button(page, 'Challenge a friend').click();
  await expect(said(page)).toContainText('The link is copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/puzzles\/streak\?run=abc&beat=1$/);
});

test('a theme is explained, starts near the player’s level, and remembers what was solved', async ({ page }) => {
  await open(page, '/puzzles/themes/arabianMate', { signedIn: true });
  const [first] = puzzlesOf(ROWS, 'arabianMate').filter(([, , , rating]) => rating >= 1300);
  await expect(page.locator('.puzzle-idea')).toContainText('knight');
  await expect(figures(page)).toContainText('0/16');
  await expect(figures(page)).toContainText(String(first![3]));
  await move(page, wrongMove(first!));
  await expect(said(page)).toContainText('is not the move. Try again.');
  await button(page, 'Show the solution').click();
  await expect(said(page)).toContainText('Missed this time');
  await expect(button(page, 'Next puzzle')).toBeFocused();
  await expect(figures(page)).toContainText('0/16');
  await button(page, 'Next puzzle').click();
  const second = puzzlesOf(ROWS, 'arabianMate').filter(([, , , rating]) => rating >= 1300)[1]!;
  await solve(page, second);
  await expect(said(page)).toContainText(`rated ${second[3]}`);
  await expect(figures(page)).toContainText('1/16');
});

test('missed puzzles come back, from this browser and from the account, until they are solved', async ({ page }) => {
  await open(page, '/puzzles/missed', { signedIn: true });
  await expect(figures(page).locator('div').first()).toContainText('2');
  await solve(page, RUN[3]!);
  await expect(figures(page).locator('div').nth(1)).toContainText('1');
  await button(page, 'Next puzzle').click();
  await button(page, 'Show the solution').click();
  await expect(said(page)).toContainText('It will wait for you');
  await button(page, 'Next puzzle').click();
  await expect(said(page)).toContainText('Nothing to put right');
  await page.reload();
  await expect(figures(page).locator('div').first()).toContainText('1');
});

test('the themes show strengths and weaknesses by period, and lead to practice', async ({ page }) => {
  const asked = await open(page, '/puzzles/themes', { signedIn: true });
  await expect(page.locator('.pt-weak strong')).toHaveText(['Pin', 'Skewer']);
  await expect(page.locator('.pt-strong strong')).toHaveText(['Back-rank mate', 'Fork']);
  await expect(page.locator('.pt-weak li').first()).toContainText('−230');
  await expect(page.locator('.rt-readout')).toContainText('1290');
  await button(page, '30 days').click();
  await expect(button(page, '30 days')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => asked).toEqual(['', '?days=30']);
  await expect(page.locator('.endgame-card')).toHaveCount(motifs.length);
  await page.locator('.pt-weak a').first().click();
  await expect(page).toHaveURL(/\/puzzles\/themes\/pin$/);
  await expect(page.getByRole('heading', { name: 'Pin', exact: true })).toBeVisible();
});

test('the themes are open to a visitor, and a failed load can be tried again', async ({ page }) => {
  await open(page, '/puzzles/themes', { locale: 'ar' });
  await expect(page.locator('.pt-me')).toContainText('سجّل الدخول أو العب كضيف');
  await expect(page.locator('.endgame-card').first()).toContainText('مات الأوبرا');
  await page.unroute('**/v1/**');
  await open(page, '/puzzles/themes', { signedIn: true, status: 500 });
  await expect(button(page, 'حاول مرة أخرى')).toBeVisible();
});

for (const locale of ['ar', 'en'] as const) {
  test(`nothing runs over the edge on a phone (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    for (const path of ['/puzzles/themes', '/puzzles/streak?run=abc', '/puzzles/themes/vukovicMate']) {
      await page.unrouteAll();
      await open(page, path, { signedIn: true, locale });
      await expect(page.locator('.endgame-card:visible, #puzzle-set-board [data-square]').first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), path).toBeLessThanOrEqual(0);
    }
  });
}
