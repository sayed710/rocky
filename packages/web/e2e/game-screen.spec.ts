import { test, expect, type Browser, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires running backend');

async function signUp(browser: Browser, baseURL: string | undefined): Promise<{ page: Page; name: string }> {
  const page = await browser.newPage({ baseURL });
  const name = 'Duel' + randomUUID().slice(0, 8);
  await page.goto('/');
  await page.fill('#auth-handle', name);
  await page.fill('#auth-email', name + '@example.test');
  await page.fill('#auth-password', randomUUID() + 'Z!');
  await page.click('#auth-register');
  await expect(page.locator('#auth-logout')).toBeVisible({ timeout: 12_000 });
  return { page, name };
}

async function play(page: Page, from: string, to: string): Promise<void> {
  await expect(page.locator('#status')).toHaveText(/your move/i);
  for (const square of [from, to]) await page.locator(`#board [data-square=${square}]`).click();
}

const overflow = (page: Page): Promise<number> =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('players see each other, the moves, and can rematch with colours swapped', async ({ browser, baseURL }) => {
  test.setTimeout(110_000);
  const [a, b] = await Promise.all([signUp(browser, baseURL), signUp(browser, baseURL)]);
  try {
    await a.page.click('#create-seek');
    await a.page.fill('#cg-opponent', b.name);
    await a.page.click('.cg-submit');
    await b.page.locator('.seek-row').filter({ hasText: a.name }).locator('.seek-accept').click({ timeout: 15_000 });
    for (const { page } of [a, b]) {
      await expect(page).toHaveURL(/\/game\//, { timeout: 15_000 });
      await expect(page.locator('#status')).toHaveText(/your move|to move/i, { timeout: 15_000 });
    }
    const first = a.page.url();
    const aIsWhite = /playing as white/i.test(await a.page.locator('#meta-role').textContent() ?? '');
    const [white, black] = aIsWhite ? [a, b] : [b, a];

    for (const { page } of [a, b]) {
      await expect(page.locator('#player-white .player-name')).toHaveText(white.name);
      await expect(page.locator('#player-black .player-name')).toHaveText(black.name);
      await expect(page.locator('#game-moves')).toBeHidden();
      await expect(page.locator('#game-rematch')).toBeHidden();
    }

    await play(white.page, 'e2', 'e4');
    await play(black.page, 'd7', 'd5');
    await play(white.page, 'e4', 'd5');
    for (const { page } of [a, b]) {
      await expect(page.locator('#game-move-list li')).toHaveText([/1\.\s*e4\s*d5/, /2\.\s*exd5/]);
      await expect(page.locator('#game-move-list [aria-current]')).toHaveText('exd5');
      await expect(page.locator('#captured-white')).toHaveAttribute('aria-label', 'Captured: pawn ×1. Ahead by 1');
      await expect(page.locator('#captured-white .cb-p-bp')).toBeVisible();
      await expect(page.locator('#captured-black')).toBeEmpty();
    }
    // The ledger comes from the server, so joining late shows all of it.
    await black.page.reload();
    await expect(black.page.locator('#game-move-list li')).toHaveCount(2);
    await expect(black.page.locator('#status')).toHaveText(/your move/i);

    await black.page.click('#action-resign');
    await black.page.click('#confirm-resign-yes');
    await expect(white.page.locator('#rematch-offer')).toBeVisible();

    await white.page.click('#rematch-offer');
    await expect(white.page.locator('#rematch-status')).toContainText(black.name);
    await expect(black.page.locator('#rematch-status')).toContainText(white.name, { timeout: 10_000 });
    await black.page.click('#rematch-decline');
    await expect(white.page.locator('#rematch-offer')).toBeVisible({ timeout: 10_000 });

    // A reload keeps waiting on the standing offer instead of forgetting it.
    await white.page.click('#rematch-offer');
    await expect(black.page.locator('#rematch-accept')).toBeVisible({ timeout: 10_000 });
    await white.page.reload();
    await expect(white.page.locator('#rematch-cancel')).toBeVisible({ timeout: 10_000 });
    await white.page.click('#rematch-cancel');
    await expect(black.page.locator('#rematch-accept')).toBeHidden({ timeout: 10_000 });

    await black.page.click('#rematch-offer');
    await white.page.click('#rematch-accept', { timeout: 10_000 });
    for (const { page } of [a, b]) {
      await expect(page).not.toHaveURL(first, { timeout: 15_000 });
      await expect(page.locator('#player-white .player-name')).toHaveText(black.name, { timeout: 15_000 });
      await expect(page.locator('#player-black .player-name')).toHaveText(white.name);
    }
    expect(a.page.url()).toBe(b.page.url());
    await expect(black.page.locator('#status')).toHaveText(/your move/i, { timeout: 15_000 });
  } finally {
    for (const { page } of [a, b]) await page.context().close();
  }
});

test('the Arabic phone layout names the computer, keeps moves left to right, and restarts at once', async ({ browser, baseURL }) => {
  test.setTimeout(110_000);
  const { page, name } = await signUp(browser, baseURL);
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.evaluate(() => fetch('/v1/health'));
    await page.locator('#play-bot, #play-computer, [data-i18n="game.actions.playComputer"]').first().click();
    await page.locator('dialog[open] button[type=submit], dialog[open] .button.primary').first().click();
    await expect(page).toHaveURL(/\/game\//, { timeout: 15_000 });
    await expect(page.locator('#player-white .player-name, #player-black .player-name')
      .filter({ hasText: 'Stockfish level 3' })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.player-name').filter({ hasText: name })).toBeVisible();
    await page.evaluate(() => {
      const select = document.querySelector<HTMLSelectElement>('#locale-select')!;
      select.value = 'ar';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('.player-name').filter({ hasText: 'Stockfish 3' })).toBeVisible();
    const first = page.url();
    await page.click('#action-resign');
    await page.click('#confirm-resign-yes');
    await expect(page.locator('#rematch-offer')).toHaveText('إعادة المباراة');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.click('#rematch-offer');
    await expect(page).not.toHaveURL(first, { timeout: 15_000 });
    await expect(page.locator('#board')).toBeVisible();
  } finally {
    await page.context().close();
  }
});

test('after a game, new opponent waits in the lobby and pairs the next player within seconds', async ({ browser, baseURL }) => {
  test.setTimeout(110_000);
  const [a, b, c] = await Promise.all([signUp(browser, baseURL), signUp(browser, baseURL), signUp(browser, baseURL)]);
  try {
    await a.page.click('#create-seek');
    await a.page.fill('#cg-opponent', b.name);
    await a.page.click('.cg-submit');
    await b.page.locator('.seek-row').filter({ hasText: a.name }).locator('.seek-accept').click({ timeout: 15_000 });
    // The creator is told by the lobby's fast refresh, not by its ten-second one.
    await expect(a.page).toHaveURL(/\/game\//, { timeout: 7_000 });
    await expect(a.page.locator('#status')).toHaveText(/your move|to move/i, { timeout: 15_000 });
    const first = a.page.url();
    await a.page.setViewportSize({ width: 360, height: 780 });
    await a.page.click('#action-resign');
    await a.page.click('#confirm-resign-yes');

    await a.page.click('#new-opponent');
    const waiting = a.page.locator('.seek-row-own');
    await expect(waiting).toBeVisible({ timeout: 15_000 });
    await expect(waiting).toBeInViewport();

    await c.page.goto('/');
    await c.page.locator('.seek-row').filter({ hasText: a.name }).locator('.seek-accept').click({ timeout: 15_000 });
    await expect(a.page).toHaveURL(/\/game\//, { timeout: 7_000 });
    expect(a.page.url()).not.toBe(first);
    await expect(a.page.locator('.player-name').filter({ hasText: c.name })).toBeVisible({ timeout: 15_000 });
  } finally {
    for (const { page } of [a, b, c]) await page.context().close();
  }
});
