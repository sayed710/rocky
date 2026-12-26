import { expect, test, type Page } from '@playwright/test';

const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();
const record = (wins: number, draws: number, losses: number) => ({ wins, draws, losses });
const BLITZ = {
  games: 9, points: [[400, 1500], [200, 1540], [60, 1580], [20, 1602], [15, 1590], [10, 1611], [6, 1620], [3, 1605], [1, 1618]].map(([days, rating]) => ({ at: ago(days!), rating })),
  highest: { rating: 1620, at: ago(6), gameId: 'g-high' }, lowest: { rating: 1500, at: ago(400), gameId: 'g-low' },
  white: record(3, 1, 1), black: record(2, 0, 2), longestWinStreak: 3, longestLossStreak: 1, current: { outcome: 'win', games: 1 },
  averageOpponent: 1570.4, bestWin: { gameId: 'g-best', at: ago(10), rating: 1702, handle: null }, wonBy: { checkmate: 3, timeout: 2 }, lostBy: { resignation: 3 },
};
const RAPID = { ...BLITZ, games: 1, points: [{ at: ago(80), rating: 1420 }], bestWin: null, white: record(0, 0, 1), black: record(0, 0, 0), wonBy: {}, lostBy: { resignation: 1 } };

async function profile(page: Page, locale = 'en', rapid: () => { status?: number; json: object } = () => ({ json: RAPID })): Promise<void> {
  await page.addInitScript((value) => localStorage.setItem('rookzen_locale_v1', value), locale);
  const pool = (speed: string, rating: number, days: number) => ({ variant: 'standard', speed, rating, rd: 61, vol: 0.06, updatedAt: ago(days) });
  await page.route('**/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v1/users/rana') return route.fulfill({ json: { user: { id: 'u1', handle: 'rana', country: null, createdAt: ago(500) }, ratings: [pool('blitz', 1618, 1), pool('rapid', 1420, 80)] } });
    if (path === '/v1/users/rana/ratings/standard/blitz') return route.fulfill({ json: BLITZ });
    if (path === '/v1/users/rana/ratings/standard/rapid') return route.fulfill(rapid());
    if (path === '/v1/users/rana/games') return route.fulfill({ json: [] });
    return route.fulfill({ status: path === '/v1/auth/refresh' ? 401 : 404, json: {} });
  });
  await page.goto('/profile/rana');
}

test('a profile opens on the pool that was played last, with its graph and numbers', async ({ page }) => {
  await profile(page);
  const stats = page.locator('#rating-stats');
  await expect(stats.getByRole('heading', { name: 'Standard · Blitz' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Blitz/ })).toHaveAttribute('aria-pressed', 'true');
  // A month has enough games to show. It starts from the rating they had back then.
  await expect(stats.getByRole('button', { name: '1 month' })).toHaveAttribute('aria-pressed', 'true');
  await expect(stats.locator('.rt-readout')).toContainText('1618');
  await expect(stats.locator('.rt-readout')).toContainText('+38 since');
  await stats.getByRole('button', { name: 'All' }).click();
  await expect(stats.getByRole('button', { name: 'All' })).toBeFocused();
  await expect(stats.locator('.rt-readout')).toContainText('+118 since');

  await expect(stats.getByRole('link', { name: '1620' })).toHaveAttribute('href', '/game/g-high');
  await expect(stats.locator('.rt-facts')).toContainText('1702Deleted account');
  await expect(stats).toContainText('Score 70%');
  await expect(stats).toContainText('Checkmate60% (3)');
});

test('the graph answers the mouse and the keyboard', async ({ page }) => {
  await profile(page);
  const plot = page.locator('.rt-plot'), readout = page.locator('.rt-readout strong');
  await plot.scrollIntoViewIfNeeded();
  const box = (await plot.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 40);
  await expect(readout).toHaveText('1580');
  await page.mouse.move(box.x + 2, box.y - 60);
  await expect(readout).toHaveText('1618');
  const slider = page.getByRole('slider', { name: 'Rating over time' });
  await slider.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(readout).toHaveText('1605');
  await expect(slider).toHaveAttribute('aria-valuetext', /^1605, /);
});

test('another pool opens in its place, and a failed load can be tried again', async ({ page }) => {
  let tries = 0;
  await profile(page, 'en', () => (tries++ ? { json: RAPID } : { status: 500, json: {} }));
  await page.getByRole('button', { name: /Rapid/ }).click();
  await expect(page.getByRole('button', { name: /Rapid/ })).toBeFocused();
  await expect(page.locator('#rating-stats')).toContainText('could not be loaded');
  await page.getByRole('button', { name: 'Try again' }).click();
  const stats = page.locator('#rating-stats');
  await expect(stats.locator('.rt-readout')).toContainText('1420');
  await expect(stats).not.toContainText('Best win');
  await expect(stats).not.toContainText('As Black');
  await expect(stats.locator('.rt-ranges button')).toHaveCount(2);
});

test('it reads in Arabic and fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await profile(page, 'ar');
  const stats = page.locator('#rating-stats');
  await expect(stats).toContainText('أعلى تقييم');
  await expect(stats).toContainText('كيف يفوز');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  // The graph stays above the numbers.
  const graph = (await stats.locator('.rt-graph').boundingBox())!, facts = (await stats.locator('.rt-facts').boundingBox())!;
  expect(graph.y + graph.height).toBeLessThan(facts.y);
  const plot = (await stats.locator('.rt-plot svg').boundingBox())!;
  expect(plot.y + plot.height).toBeLessThan(facts.y);
});

test('an answer that comes late does not land on the next profile', async ({ page }) => {
  await profile(page);
  let answer = (): void => {};
  await page.route('**/v1/users/rana/ratings/standard/rapid', async (route) => {
    await new Promise<void>((resolve) => { answer = resolve; });
    await route.fulfill({ json: RAPID });
  });
  await page.route('**/v1/users/sara', (route) => route.fulfill({ json: { user: { id: 'u2', handle: 'sara', country: null, createdAt: ago(5) }, ratings: [] } }));
  const late = page.waitForRequest('**/ratings/standard/rapid');
  await page.getByRole('button', { name: /Rapid/ }).click();
  await late;
  await page.evaluate(() => {
    const link = Object.assign(document.createElement('a'), { href: '/profile/sara', id: 'next-profile', textContent: 'sara' });
    link.dataset['route'] = 'profile';
    document.querySelector('#profile')!.prepend(link);
  });
  await page.locator('#next-profile').click();
  await expect(page.locator('#profile-handle')).toHaveText('sara');
  const answered = page.waitForResponse('**/ratings/standard/rapid');
  answer();
  await answered;
  await page.waitForTimeout(200);
  await expect(page.locator('#profile-ratings .rating-row')).toHaveCount(0);
  await expect(page.locator('#rating-stats')).toBeHidden();
});
