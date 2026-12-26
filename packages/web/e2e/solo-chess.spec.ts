/** Solo chess (ADR-0198). Nothing here needs a server. */
import { expect, test, type Page } from '@playwright/test';
import { captures, countPieces, dayBoard, levelBoard, solution, squareName, take, type Capture, type SoloBoard } from '../src/app/solo-chess.js';
import { localDay } from '../src/app/training-day.js';

async function open(page: Page, path: string, locale: 'en' | 'ar' = 'en'): Promise<void> {
  await page.route('**/v1/**', (route) => route.fulfill({ status: 401, json: {} }));
  await page.addInitScript((one) => { localStorage.setItem('rookzen_locale_v1', one); }, locale);
  await page.goto(path);
}
const said = (page: Page) => page.locator('#solo .learn-said');
const figure = (page: Page, i: number) => page.locator('#solo .learn-counts dd').nth(i);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function play(page: Page, [from, to]: Capture): Promise<void> {
  await page.locator(`#solo-board [data-square=${squareName(from)}]`).click();
  await page.locator(`#solo-board [data-square=${squareName(to)}]`).click();
}
async function clear(page: Page, board: SoloBoard): Promise<void> {
  for (const way of solution(board)!) await play(page, way);
}

test('a level is cleared, remembered, and leads to the next', async ({ page }) => {
  await open(page, '/solo');
  await expect(page).toHaveTitle(/^Solo chess/);
  await expect(figure(page, 0)).toHaveText('1');
  await clear(page, levelBoard(1));
  await expect(said(page)).toContainText('All by yourself.');
  await expect(page.locator('.solo-ladder .is-clean')).toHaveText(['1']);
  await button(page, 'Next level').click();
  await expect(figure(page, 0)).toHaveText('2');
  await expect(page).toHaveURL(/level=2$/);
  await page.goto('/solo');
  await expect(figure(page, 0)).toHaveText('2');
  await page.getByRole('button', { name: 'Ten levels on' }).click();
  await expect(figure(page, 0)).toHaveText('12');
  await expect(figure(page, 1)).toHaveText(String(countPieces(levelBoard(12))));
});

/** A capture after which the board cannot be cleared any more, though there may still be moves. */
function trap(): { readonly level: number; readonly way: Capture } {
  for (let level = 9; level < 40; level++) {
    const board = levelBoard(level), way = captures(board).find((one) => !solution(take(board, one)));
    if (way) return { level, way };
  }
  throw new Error('no level with a trap');
}

test('a wrong turn can be taken back, a hint says when it is too late, and help is remembered', async ({ page }) => {
  const { level, way } = trap(), board = levelBoard(level);
  await open(page, `/solo?level=${level}`);
  await expect(button(page, 'Take back')).toBeDisabled();
  await play(page, way);
  await expect(page.locator('#solo-board .cb-note').first()).toHaveText('1');
  await button(page, 'Hint').click();
  await expect(said(page)).toContainText('cannot be cleared any more');
  await button(page, 'Take me back to where it was possible').click();
  await expect(figure(page, 1)).toHaveText(String(countPieces(board)));
  await button(page, 'Hint').click();
  await expect(page.locator('#solo-board .review-suggestion')).toHaveCount(1);
  await expect(said(page)).toContainText('takes on');
  await clear(page, board);
  await expect(said(page)).toContainText('With a hint this time');
  await expect(page.locator('.solo-ladder .is-done')).toHaveText([String(level)]);
});

test('today’s board is the same for everybody and counts the days', async ({ page }) => {
  await open(page, '/solo/today');
  await clear(page, dayBoard(localDay()));
  await expect(said(page)).toContainText('A new board comes tomorrow.');
  await expect(figure(page, 0)).toHaveText('1');
  await page.getByRole('link', { name: 'Go on with the levels' }).click();
  await expect(page).toHaveURL(/\/solo$/);
});

test('a board of the day that a friend sends stays that board, and a page left open gets the new one', async ({ page }) => {
  const today = localDay();
  await page.clock.install();
  await open(page, `/solo/today?day=${today - 3}`);
  await clear(page, dayBoard(today - 3));
  await expect(said(page)).toContainText('your friend sent');
  await expect(figure(page, 2)).toHaveText('0');
  await page.goto(`/solo/today?day=${today + 9}`);
  await clear(page, dayBoard(today));
  await expect(figure(page, 0)).toHaveText('1');
  await page.clock.setSystemTime(Date.now() + 86_400_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await clear(page, dayBoard(today + 1));
  await expect(figure(page, 0)).toHaveText('2');
});

test('three minutes against the clock', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => { Math.random = () => 0.25; });
  await open(page, '/solo/rush');
  await expect(figure(page, 0)).toContainText('3:00');
  await button(page, 'Start').click();
  await expect(button(page, 'Leave it out, −10 s')).toBeEnabled();
  const { rushBoard } = await import('../src/app/solo-chess.js');
  await clear(page, rushBoard(250_000, 0));
  await expect(figure(page, 1)).toHaveText('1');
  await page.clock.runFor(1000);
  await clear(page, rushBoard(250_000, 1));
  await page.clock.runFor(1000);
  await button(page, 'Leave it out, −10 s').click();
  await expect(figure(page, 0)).toContainText('2:4');
  await page.clock.runFor(180_000);
  await expect(said(page)).toContainText('2 cleared');
  await expect(said(page)).toContainText('A new best!');
  await expect(button(page, 'Again')).toBeVisible();
  await page.reload();
  await expect(figure(page, 2)).toHaveText('2');
});

for (const locale of ['ar', 'en'] as const) {
  test(`nothing runs over the edge on a phone (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    for (const path of ['/solo?level=130', '/solo/today', '/solo/rush']) {
      await open(page, path, locale);
      await expect(page.locator('#solo-board .cb-piece').first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), path).toBeLessThanOrEqual(0);
    }
  });
}
