/** Today's training: the plan, the steps it leads to, and what counts. The server is stood in for. */
import { expect, test, type Page } from '@playwright/test';

const SESSION = {
  user: { id: 'fan', handle: 'fan', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'fan-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
const PLAYER = { rating: 1240, provisional: false, played: 40, solved: 25, streak: 2, bestStreak: 6, recent: [] };
/** 1.e4 e5 2.Nf3 f6: the player's habit; 2…Nc6 is better. */
const SLIP = {
  position: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -', white: false, uci: 'f7f6', san: 'f6', accepted: ['b8c6', 'd7d6'], best: 'Nc6',
  games: 12, record: { games: 12, wins: 1, draws: 1, losses: 10, score: 0.125 }, line: '1.e4 e5 2.Nf3',
};
const SECOND = { ...SLIP, position: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -', uci: 'g7g5', san: 'g5', accepted: ['e7e5'], best: 'e5', games: 5, line: '1.e4' };
const localDay = (): number => { const at = new Date(); return Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000; };

interface Setting { signedIn?: boolean; locale?: string; due?: number; solvedDaily?: boolean; kept?: Record<string, unknown>; path?: string }
async function open(page: Page, { signedIn = true, locale = 'en', due = 0, solvedDaily = false, kept = {}, path = '/training' }: Setting = {}): Promise<void> {
  await page.addInitScript(([language, known, stored]) => {
    if (localStorage.getItem('rookzen_locale_v1')) return;
    localStorage.setItem('rookzen_locale_v1', language);
    if (known) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'fan', handle: 'fan' }));
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, JSON.stringify(value));
  }, [locale, signedIn, kept] as const);
  const today = Math.floor(Date.now() / 86_400_000);
  await page.route('**/v1/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/auth/refresh') return signedIn ? route.fulfill({ json: SESSION }) : route.fulfill({ status: 401, json: {} });
    if (pathname === '/v1/me/puzzles') return route.fulfill({ json: PLAYER });
    if (pathname === '/v1/me/puzzles/next') return route.fulfill({ json: { player: PLAYER, puzzle: { id: 'one', fen: '6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', line: ['a1a8'], rating: 900, themes: ['mateIn1'] } } });
    if (pathname === '/v1/me/puzzles/one/answer') return route.fulfill({ json: { change: 8, player: { ...PLAYER, rating: 1248 } } });
    if (pathname === '/v1/me/mistakes') return route.fulfill({ json: { cards: [], due, learning: 6, memorised: 2, nextAt: null } });
    if (pathname === '/v1/me/daily-puzzles') return route.fulfill({ json: { today, days: solvedDaily ? [{ day: today, onTime: true }] : [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(path);
}
const steps = (page: Page) => page.locator('.tr-step');
const planned = (list: readonly object[], did: object = {}, finished: number[] = [], owner?: string): Record<string, unknown> =>
  ({ 'morphy.training': { minutes: 20, today: { day: localDay(), steps: list, did, owner }, finished } });

test('a visitor gets a plan without an account, and another length makes another plan', async ({ page }) => {
  await open(page, { signedIn: false });
  await expect(steps(page)).toHaveCount(3);
  await expect(steps(page).first()).toContainText('Daily puzzle');
  await expect(page.getByRole('link', { name: 'Study my games' })).toHaveAttribute('href', '/insights');
  await page.getByRole('button', { name: '40 min' }).click();
  await expect(steps(page)).toHaveCount(5);
  await expect(page.getByRole('button', { name: '40 min' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '40 min' })).toBeFocused();
  await page.reload();
  await expect(steps(page)).toHaveCount(5);
});

test('a page left open over midnight gets the plan of the new day, and another player a plan of their own', async ({ page }) => {
  await open(page, { kept: planned([{ kind: 'puzzles', count: 1 }], {}, [], 'somebody else') });
  await expect(steps(page)).toHaveCount(3);
  await page.evaluate(() => {
    const kept = JSON.parse(localStorage.getItem('morphy.training')!);
    localStorage.setItem('morphy.training', JSON.stringify({ ...kept, today: { ...kept.today, day: kept.today.day - 1, steps: [] } }));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(steps(page)).toHaveCount(3);
});

test('mistakes that are due and the player’s own opening go into the plan', async ({ page }) => {
  await open(page, { due: 2, solvedDaily: true, kept: {
    'morphy.insights': { at: 1, slips: [SLIP], fix: { family: 'Scandinavian Defense', white: false, moves: ['e2e4', 'd7d5'] } },
    'morphy.training': { minutes: 40, today: { day: 1, steps: [], did: {} }, finished: [localDay() - 1, localDay() - 2] },
  } });
  await expect(steps(page)).toHaveCount(6);
  await expect(steps(page).first()).toHaveClass(/is-done/);
  await expect(steps(page).nth(2)).toContainText('2 positions you went wrong in are due again.');
  await expect(steps(page).nth(3)).toContainText('Scandinavian');
  await expect(steps(page).nth(3)).toContainText('costs you points in your own games');
  await expect(page.locator('.tr-streak')).toContainText('2 days');
  await expect(page.locator('.tr-week .is-done')).toHaveCount(2);
  await expect(page.locator('.tr-skill').first()).toContainText('Next goal: 1300');
});

test('the strip counts the puzzles and leads on to the next step', async ({ page }) => {
  await open(page, { kept: planned([{ kind: 'puzzles', count: 1 }, { kind: 'endgames', count: 1, id: 'queen' }], {}, [], 'fan') });
  await steps(page).first().getByRole('link').click();
  const strip = page.getByRole('complementary', { name: 'Today’s training' });
  await expect(strip).toContainText('0/1');
  const board = page.locator('#puzzle-board');
  await board.locator('[data-square="a1"]').click();
  await board.locator('[data-square="a8"]').click();
  await expect(strip).toContainText('Next: Endgame: Queen');
  await strip.getByRole('link', { name: 'Go on' }).click();
  await expect(page).toHaveURL(/\/endgames\/queen$/);
  await expect(strip).toContainText('0/1');
});

test('the repeated mistakes are practised by themselves, and the last step finishes the day', async ({ page }) => {
  await open(page, { signedIn: false, kept: { 'morphy.insights': { at: 1, slips: [SLIP, SECOND] }, ...planned([{ kind: 'slips', count: 2 }], {}, [localDay() - 1]) } });
  await steps(page).getByRole('link').click();
  await expect(page.locator('.in-form')).toBeHidden();
  const side = page.locator('.in-side'), board = page.locator('#insight-board');
  const play = async (from: string, to: string): Promise<void> => { await board.locator(`[data-square="${from}"]`).click(); await board.locator(`[data-square="${to}"]`).click(); };
  for (let i = 0; i < 2; i++) {
    await expect(side).toContainText(`Mistake ${i + 1} of 2`);
    const knight = await side.getByText('1.e4 e5 2.Nf3').isVisible();
    if (knight) await play('b8', 'c6'); else await play('e7', 'e5');
    await expect(side).toContainText('Right. Play this next time.');
    await side.getByRole('button', { name: i ? 'Finish' : 'Next' }).click();
  }
  await expect(page).toHaveURL(/\/training$/);
  await expect(page.getByText('That is all for today. Well done.')).toBeVisible();
  await expect(page.locator('.tr-streak')).toContainText('2 days');
});

test('the daily puzzle opens over the plan and ticks its step', async ({ page }) => {
  await open(page, { signedIn: false, kept: planned([{ kind: 'daily', count: 1 }, { kind: 'puzzles', count: 5 }]) });
  await steps(page).first().getByRole('button').click();
  const dialog = page.locator('#training-panel');
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem('seen', 'yes');
  });
  await dialog.getByRole('button', { name: 'Hint' }).click();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(steps(page).first()).not.toHaveClass(/is-done/);
});

test('the front page shows how far the day is', async ({ page }) => {
  await open(page, { signedIn: false, path: '/', kept: planned([{ kind: 'daily', count: 1 }, { kind: 'puzzles', count: 5 }], { daily: ['solved'] }, [localDay() - 1]) });
  const link = page.locator('.tr-home');
  await expect(link).toContainText('Next: 5 puzzles at your level');
  await expect(link).toContainText('1 day in a row');
  await link.click();
  await expect(page).toHaveURL(/\/training$/);
});

for (const [locale, width] of [['ar', 1280], ['ar', 390], ['en', 360]] as const) {
  test(`nothing runs over the edge (${locale}, ${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, { locale, due: 3, kept: { 'morphy.training': { minutes: 40, today: { day: 1, steps: [], did: {} }, finished: [localDay() - 1] } } });
    await expect(steps(page)).toHaveCount(6);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/training-${locale}-${width}.png`, fullPage: true });
    await page.goto('/puzzles');
    await expect(page.locator('.tr-bar')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/training-bar-${locale}-${width}.png` });
  });
}
