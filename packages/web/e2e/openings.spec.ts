/** Openings learned with every move shown, then played from memory. Nothing here needs a server. */
import { expect, test, type Page } from '@playwright/test';

async function start(page: Page, locale = 'en'): Promise<void> {
  await page.route('**/v1/**', (route) => route.fulfill({ status: 401, json: { error: { code: 'unauthorized', message: 'no' } } }));
  await page.addInitScript((chosen) => { localStorage.setItem('rookzen_locale_v1', chosen); }, locale);
}
const play = async (page: Page, from: string, to: string) => {
  await page.locator(`#opening-board [data-square=${from}]`).click();
  await page.locator(`#opening-board [data-square=${to}]`).click();
};
const said = (page: Page) => page.locator('.learn-said');
const GAMBIT = [['e2', 'e4'], ['b1', 'c3'], ['f2', 'f4'], ['f4', 'e5'], ['g1', 'f3'], ['d2', 'd4']] as const;
const SAN = ['e4', 'Nc3', 'f4', 'fxe5', 'Nf3', 'd4'];

test('a line is shown, then played from memory, and the next one follows', async ({ page }) => {
  await start(page);
  await page.goto('/openings/vienna');
  await expect(page.locator('#opening-title')).toHaveText('Vienna Game');
  for (const [i, [from, to]] of GAMBIT.entries()) {
    await expect(said(page)).toContainText(`Play \u2066${SAN[i]}\u2069.`);
    await expect(page.locator('#opening-board .review-suggestion')).toBeVisible();
    await play(page, from, to);
  }
  await expect(said(page)).toContainText('Now play it from memory');
  await page.getByRole('button', { name: 'Play it from memory' }).click();

  await expect(page.locator('#opening-board .review-suggestion')).toHaveCount(0);
  for (const [i, [from, to]] of GAMBIT.entries()) {
    await expect(said(page)).toContainText('Your move');
    await expect(page.locator('.rg-line button')).toHaveCount(2 * i);
    await play(page, from, to);
  }
  await expect(said(page)).toContainText('all from memory');
  await expect(page.locator('.opening-line').first()).toContainText('✓');
  // The moves can be stepped through now.
  await page.locator('.rg-line button').first().click();
  await expect(page.locator('#opening-board [data-square=e4] .cb-piece')).toBeVisible();
  await expect(page.locator('#opening-board [data-square=e7] .cb-piece')).toBeVisible();
  await page.getByRole('button', { name: 'Next line' }).click();
  await expect(page.locator('.opening-line[aria-current]')).toContainText('taken');
  await expect(said(page)).toContainText('Play');

  await page.getByRole('link', { name: 'All openings' }).click();
  await expect(page.locator('.endgame-card', { hasText: 'Vienna Game' })).toContainText('1/3');
});

test('a good move of another line costs nothing', async ({ page }) => {
  await start(page);
  await page.goto('/openings/italian');
  await page.getByRole('button', { name: 'Play it from memory' }).click();
  const quiet = [['e2', 'e4'], ['g1', 'f3'], ['f1', 'c4'], ['c2', 'c3'], ['d2', 'd3'], ['e1', 'g1'], ['f1', 'e1']] as const;
  for (const [i, [from, to]] of quiet.entries()) {
    await expect(page.locator('.rg-line button')).toHaveCount(2 * i);
    await expect(said(page)).toContainText('Your move');
    if (to === 'd3') {
      await play(page, 'd2', 'd4');
      await expect(said(page)).toContainText('is good too');
    }
    await play(page, from, to);
  }
  await expect(said(page)).toContainText('all from memory');
});

test('a wrong move is put back, a move of another line is called good, and help is remembered', async ({ page }) => {
  await start(page);
  await page.goto('/openings/italian');
  await page.getByRole('button', { name: 'Play it from memory' }).click();
  await play(page, 'd2', 'd4');
  await expect(said(page)).toContainText('is not the move of this line');
  await expect(page.locator('#opening-board [data-square=d2] .cb-piece')).toBeVisible();
  // What was said follows the language too.
  await page.locator('#open-settings').click();
  await page.locator('#locale-select').selectOption('ar');
  await expect(said(page)).toContainText('ليست نقلة هذا الخط');
  await page.locator('#locale-select').selectOption('en');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Hint' }).click();
  await expect(said(page)).toContainText('e2');
  const reveal = page.getByRole('button', { name: 'Show the move' });
  for (const moves of [2, 4, 6, 8]) {
    await reveal.click();
    await expect(page.locator('.rg-line button')).toHaveCount(moves);
  }
  await play(page, 'd2', 'd4');
  await expect(said(page)).toContainText('it is the line “Centre attack”');
  for (const moves of [10, 12, 13]) {
    await reveal.click();
    await expect(page.locator('.rg-line button')).toHaveCount(moves);
  }
  await expect(said(page)).toContainText('with help or a wrong try');
  await expect(page.getByRole('button', { name: 'Next line' })).toBeFocused();
  await expect(page.locator('.opening-line').first().getByRole('img', { name: 'Learned with help' })).toBeVisible();
});

test('as Black the board is turned and White begins', async ({ page }) => {
  await start(page, 'ar');
  await page.goto('/openings/najdorf');
  await expect(page.locator('.rg-line button').first()).toHaveText('1. e4');
  const [e8, e1] = await Promise.all(['e8', 'e1'].map((square) => page.locator(`#opening-board [data-square=${square}]`).boundingBox()));
  expect(e8!.y).toBeGreaterThan(e1!.y);
  await play(page, 'c7', 'c5');
  await expect(page.locator('.rg-line button')).toHaveCount(3);
});

test('the list fits every width, and an unknown opening is not found', async ({ page }) => {
  await start(page, 'ar');
  for (const width of [360, 820, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ['/openings', '/openings/italian']) {
      await page.goto(path);
      await expect(page.locator(path === '/openings' ? '.endgame-card' : '.opening-line').first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    }
  }
  await page.goto('/openings/nothing');
  await expect(page.locator('#opening-page')).toBeHidden();
});
