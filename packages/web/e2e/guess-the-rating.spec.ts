/** Guess the rating: games of Lichess arenas, which these tests stand in for. */
import { expect, test, type Page } from '@playwright/test';

const MOVES = Array.from({ length: 10 }, () => 'Nf3 Nf6 Ng1 Ng8').join(' ');
const ONE = (at: number) => JSON.stringify({
  id: `game000${at}`, variant: 'standard', status: at % 2 ? 'resign' : 'mate', winner: at % 2 ? 'white' : 'black', moves: MOVES, clock: { initial: 300, increment: 0 },
  clocks: Array.from({ length: 40 }, (_, i) => 30_000 - i * 100), players: { white: { user: { name: `Anna${at}` }, rating: 1490 }, black: { user: { name: `Omar${at}` }, rating: 1510 } },
});
const ARENA = { id: 'arena001', rated: true, variant: { key: 'standard' }, clock: { limit: 300, increment: 0 }, nbPlayers: 90 };

async function open(page: Page, lichess: { answer: number }, locale = 'en', games = Array.from({ length: 7 }, (_, i) => ONE(i))): Promise<string[]> {
  const asked: string[] = [];
  await page.addInitScript((language) => { if (!localStorage.getItem('rookzen_locale_v1')) localStorage.setItem('rookzen_locale_v1', language); }, locale);
  await page.route('**/v1/**', (route) => route.fulfill({ status: 401, json: {} }));
  await page.route('https://lichess.org/**', (route) => {
    const { pathname } = new URL(route.request().url());
    asked.push(pathname);
    if (lichess.answer !== 200) return route.fulfill({ status: lichess.answer, body: '' });
    if (pathname === '/api/tournament') return route.fulfill({ json: { created: [], started: [ARENA], finished: [] } });
    return route.fulfill({ contentType: 'application/x-ndjson', body: `${games.join('\n')}\n` });
  });
  await page.goto('/guess-the-rating');
  return asked;
}
const guess = (page: Page, value: string) => page.getByRole('slider', { name: 'Your guess' }).fill(value);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('a round of five games, from the first guess to the result', async ({ page }) => {
  const asked = await open(page, { answer: 200 });
  const names = page.locator('.watch-seat bdi'), said = page.locator('.learn-said');
  await expect(said).toContainText('Blitz');
  await expect(names).toHaveText(['Black', 'White']);
  await expect(page.locator('#rating-guess')).not.toContainText('1490');
  await expect(button(page, 'This is my guess')).toBeDisabled();

  for (const [i, value] of ['1500', '1550', '1775', '2300', '1400'].entries()) {
    await guess(page, value);
    await button(page, 'This is my guess').click();
    await expect(names.nth(1)).toContainText('Anna');
    await expect(page.locator('.watch-rating')).toHaveText(['1510', '1490']);
    if (i === 0) await expect(said).toContainText('Spot on!');
    if (i === 2) await expect(said).toContainText('You guessed 275 too high.');
    await expect(page.getByRole('img', { name: `Your guess ${value}, the real rating 1500` })).toBeVisible();
    await expect(button(page, i < 4 ? 'Next game' : 'See the round')).toBeFocused();
    await page.keyboard.press('Enter');
  }
  await expect(said).toContainText('339 of 500 points');
  await expect(said).toContainText('Your best round yet!');
  await expect(said).toContainText('you usually guess too high');
  await expect(page.locator('.guess-results li')).toHaveCount(5);
  await expect(page.locator('.guess-results a').first()).toHaveAttribute('href', /^https:\/\/lichess\.org\/game000\d$/);
  const shown = await page.locator('.guess-results a').evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
  expect(new Set(shown).size, 'no game twice').toBe(5);
  await button(page, 'Another round').click();
  await expect(page.getByRole('slider')).toBeFocused();
  await expect(names).toHaveText(['Black', 'White']);
  expect(asked.every((path) => path.startsWith('/api/tournament'))).toBe(true);
});

test('guessed games do not come back, and one that cannot be read is passed over', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('morphy.ratingGuess', JSON.stringify({ seen: [0, 1, 2, 3, 4].map((at) => `game000${at}`), games: 5, off: 0, high: 0, best: 0 })));
  const broken = ONE(5).replace('Nf3 Nf6', 'Nf6 Nf6');
  await open(page, { answer: 200 }, 'en', [0, 1, 2, 3, 4, 6].map(ONE).concat(broken));
  await guess(page, '1500');
  await button(page, 'This is my guess').click();
  await expect(page.locator('.watch-seat bdi').nth(1)).toContainText('Anna6');
  await button(page, 'Next game').click();
  await expect(page.locator('.learn-said')).toContainText('You have guessed every game there is right now');
  await expect(button(page, 'Try again')).toBeVisible();
  await expect(page.locator('.learn-counts dd').nth(0)).toContainText('2/5');
});

test('the moves can be walked through, played and analysed', async ({ page }) => {
  await open(page, { answer: 200 });
  const said = page.locator('.learn-said'), clocks = page.locator('.watch-clock');
  await expect(said).toContainText('Blitz');
  await page.keyboard.press('ArrowRight');
  await expect(said).toContainText('1.Nf3');
  await expect(page.locator('#rating-guess [data-square=f3] .cb-piece')).toHaveCount(1);
  await button(page, 'Last move').click();
  await expect(said).toContainText(/won by/);
  await expect(clocks).toHaveText(['4:21', '4:22']);
  await button(page, 'Start').click();
  await button(page, 'Play the game').click();
  await expect(said).toContainText('1...Nf6');
  await button(page, 'Pause').click();
  await button(page, 'Higher').click();
  await expect(page.locator('.guess-ask output')).toHaveText('1525');
  await button(page, 'This is my guess').click();
  await button(page, 'Analyse').click();
  await expect(page).toHaveURL(/\/analysis$/);
  await expect(page.locator('#analysis-page [aria-current]')).toHaveText('Nf6');
});

for (const [status, words] of [[429, 'Try again in a minute'], [500, 'Lichess did not answer']] as const) {
  test(`says what to do when Lichess answers ${status}, and tries again`, async ({ page }) => {
    const lichess = { answer: status as number };
    await open(page, lichess);
    await expect(page.locator('.learn-said')).toContainText(words);
    await expect(button(page, 'This is my guess')).toBeHidden();
    lichess.answer = 200;
    await button(page, 'Try again').click();
    await expect(page.getByRole('slider')).toBeVisible();
  });
}

for (const [locale, width] of [['ar', 1366], ['en', 1366], ['ar', 360], ['en', 360]] as const) {
  test(`fits the screen in ${locale} at ${width}, and the main button stays where it was`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await open(page, { answer: 200 }, locale);
    const slider = page.getByRole('slider'), main = page.locator('.rg-actions .primary:visible');
    await slider.fill('1700');
    const top = () => main.evaluate((one) => one.getBoundingClientRect().top + scrollY);
    const before = await top();
    await main.click();
    await expect(page.locator('.guess-scale')).toBeVisible();
    expect(Math.abs(await top() - before)).toBeLessThan(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    if (width > 1000) await expect(page.locator('.rg-nav')).toBeInViewport({ ratio: 1 });
  });
}
