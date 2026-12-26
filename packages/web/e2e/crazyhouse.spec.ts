import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires running backend');

async function signUp(page: Page): Promise<string> {
  const name = `House${randomUUID().slice(0, 8)}`;
  await page.goto('/');
  await page.fill('#auth-handle', name);
  await page.fill('#auth-email', `${name}@example.test`);
  await page.fill('#auth-password', `${randomUUID()}Z!`);
  await page.click('#auth-register');
  await expect(page.locator('#auth-logout')).toBeVisible({ timeout: 12_000 });
  return name;
}

const square = (page: Page, name: string) => page.locator(`#board [data-square=${name}]`);
const hand = (page: Page, color: 'white' | 'black', role: string) => page.locator(`#board-pocket-${color} [data-drop="${role}@"]`);

async function move(page: Page, from: string, to: string): Promise<void> {
  await expect(page.locator('#status')).toHaveText(/your move/i);
  await square(page, from).click();
  await square(page, to).click();
  await expect(square(page, to).locator('.cb-piece')).toBeVisible();
}

test('two players take pieces and drop them back on the board', async ({ browser, baseURL }) => {
  test.setTimeout(110_000);
  const [white, black] = [await browser.newPage({ baseURL }), await browser.newPage({ baseURL })];
  try {
    const [, blackName] = [await signUp(white), await signUp(black)];
    await black.setViewportSize({ width: 390, height: 844 });
    await white.click('#create-seek');
    await white.fill('#cg-opponent', blackName);
    await white.click('.cg-more-toggle');
    for (const choice of ['input[name="cg-variant"][value="crazyhouse"]', 'input[name="cg-color"][value="white"]']) {
      await white.locator(`label:has(${choice})`).click();
      await expect(white.locator(choice)).toBeChecked();
    }
    await white.click('.cg-submit');
    await black.locator('.seek-accept').first().click({ timeout: 15_000 });
    await expect(black).toHaveURL(/\/game\//, { timeout: 15_000 });
    await expect(white).toHaveURL(black.url(), { timeout: 15_000 });

    // Empty hands take no part, and nothing on the phone runs off the side.
    await expect(hand(white, 'white', 'P')).toBeDisabled();
    expect(await black.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await move(white, 'e2', 'e4');
    await move(black, 'd7', 'd5');
    await move(white, 'e4', 'd5');
    await expect(hand(white, 'white', 'P')).toBeEnabled();
    await expect(hand(black, 'white', 'P')).toBeDisabled(); // not Black's to use
    await expect(hand(black, 'white', 'P')).toHaveAttribute('aria-label', 'pawn, 1 in hand');
    await move(black, 'd8', 'd5');

    // Black chooses a drop while White thinks; White drops with the keyboard and the mouse.
    await expect(white.locator('#status')).toHaveText(/your move/i);
    await hand(black, 'black', 'P').click();
    await square(black, 'e6').click();
    await expect(hand(black, 'black', 'P')).toHaveClass(/cb-premove/);
    await hand(white, 'white', 'P').press('Enter');
    await expect(hand(white, 'white', 'P')).toHaveAttribute('aria-pressed', 'true');
    await expect(square(white, 'e4')).toHaveClass(/cb-legal/);
    await expect(square(white, 'e8')).not.toHaveClass(/cb-legal/); // no pawn on the last rank
    await square(white, 'e4').click();
    await expect(square(white, 'e4').locator('.cb-piece')).toBeVisible();
    await expect(hand(white, 'white', 'P')).toBeDisabled();
    await expect(square(white, 'e6').locator('.cb-piece')).toBeVisible();
    await expect(hand(black, 'black', 'P')).toBeDisabled();

    // Taking the queen puts it in hand; it is then dragged onto the board.
    await move(white, 'e4', 'd5');
    await move(black, 'e6', 'd5');
    await expect(white.locator('#status')).toHaveText(/your move/i);
    const from = (await hand(white, 'white', 'Q').boundingBox())!, to = (await square(white, 'e5').boundingBox())!;
    await white.mouse.move(from.x + 20, from.y + 20);
    await white.mouse.down();
    await white.mouse.move(to.x + 20, to.y + 20, { steps: 5 });
    await expect(white.locator('.cb-float')).toBeVisible();
    await white.mouse.up();
    await expect(square(white, 'e5').locator('.cb-piece')).toBeVisible();
    await expect(white.locator('#game-move-list')).toContainText('Q@e5');
    await expect(hand(white, 'white', 'Q')).toBeDisabled();

    // At every size the name, the hand and the clock stay inside the player's own seat.
    for (const [width, height] of [[1366, 768], [900, 900], [844, 390], [390, 844]] as const) {
      await white.setViewportSize({ width, height });
      const spill = await white.locator('.clock-side').evaluateAll((seats) => seats.flatMap((seat) => {
        const outer = seat.getBoundingClientRect();
        return [...seat.querySelectorAll('.player-name, .pocket, .clock-time')].map((part) => part.getBoundingClientRect())
          .filter((part) => part.top < outer.top - 1 || part.bottom > outer.bottom + 1 || part.right > outer.right + 1);
      }));
      expect(spill, `${width}x${height}`).toEqual([]);
    }

    // The whole game, hands included, comes back after a reload.
    await black.reload();
    await expect(square(black, 'e5').locator('.cb-p-wq')).toBeVisible({ timeout: 15_000 });
    await expect(hand(black, 'black', 'P')).toHaveAttribute('aria-label', 'pawn, 1 in hand');
    await expect(hand(black, 'white', 'Q')).toHaveAttribute('data-held', '0');
  } finally {
    await white.context().close();
    await black.context().close();
  }
});
