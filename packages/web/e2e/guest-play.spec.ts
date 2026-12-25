/** Playing without an account, and keeping the games on making one (ADR-0179). */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires running backend');

const enter = async (browser: Browser, baseURL: string | undefined): Promise<Page> => {
  const page = await browser.newPage({ baseURL });
  await page.goto('/');
  await page.getByRole('button', { name: 'Play without an account' }).click();
  await expect(page.locator('#auth-status')).toHaveText(/^Guest-[0-9a-f]{8}$/, { timeout: 15_000 });
  await expect(page.locator('#auth')).toBeHidden();
  await expect(page.locator('#play-bot')).toBeFocused();
  return page;
};

test('a guest plays the computer, and registering keeps the game', async ({ browser, baseURL }) => {
  const page = await enter(browser, baseURL);
  try {
    await page.click('#play-bot');
    await page.locator('.pb-dialog button[type=submit]').click();
    await expect(page).toHaveURL(/\/game\//, { timeout: 15_000 });
    const game = new URL(page.url()).pathname;
    await expect(page.locator('#board [data-square=e2]')).toBeVisible();

    await page.goto('/');
    await expect(page.locator('#play-bot')).toBeEnabled({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Register' }).click();
    await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
    await expect(page.locator('#auth-guest')).toBeHidden();
    const handle = 'Kept' + randomUUID().slice(0, 8);
    await page.fill('#auth-handle', handle);
    await page.fill('#auth-password', randomUUID() + 'Z!');
    await page.fill('#auth-email', handle + '@example.test');
    await page.locator('#auth-email').press('Enter'); // In this card Enter registers, it does not sign in.
    await expect(page.locator('#auth-status')).toHaveText('Signed in as ' + handle, { timeout: 15_000 });
    await expect(page.locator('#auth-logout')).toBeVisible();
    await expect(page.locator('#auth-join')).toBeHidden();

    await page.goto('/profile');
    await expect(page.locator(`a[href^="${game}"]`).first()).toBeVisible({ timeout: 15_000 });
  } finally { await page.context().close(); }
});

test('two guests play each other, and are offered nothing that needs an account', async ({ browser, baseURL, request }) => {
  const a = await enter(browser, baseURL);
  const b = await enter(browser, baseURL);
  try {
    const member = 'Rated' + randomUUID().slice(0, 8);
    const registered = await request.post('/v1/auth/register', { data: { handle: member, password: randomUUID() + 'Z!', email: member + '@example.test' } });
    const { tokens } = await registered.json();
    const headers = { authorization: 'Bearer ' + tokens.accessToken };
    const seek = await request.post('/v1/seeks', {
      headers, data: { variant: 'standard', rated: true, timeControl: { kind: 'increment', initialMs: 180_000, incrementMs: 0, delayMs: 0 } },
    });
    expect(seek.status()).toBe(201);
    await expect(b.locator('.seek-row').filter({ hasText: member }).getByRole('button', { name: 'Needs an account' })).toBeDisabled({ timeout: 15_000 });
    await request.delete('/v1/seeks/' + (await seek.json()).id, { headers }); // The other tests share this lobby.

    await a.click('#create-seek');
    await expect(a.locator('#create-game-form')).toBeVisible();
    for (const hidden of ['input[value=rated]', 'input[value=daily]', '#cg-opponent']) await expect(a.locator(hidden)).toBeHidden();
    await a.click('.cg-submit');
    const name = await a.locator('#auth-status').innerText();
    await b.locator('.seek-row').filter({ hasText: name }).locator('.seek-accept').click({ timeout: 15_000 });
    await expect(b).toHaveURL(/\/game\//, { timeout: 15_000 });
    await expect(a).toHaveURL(b.url(), { timeout: 15_000 });
    await expect(a.locator('#status')).toHaveText(/your move|white to move/i, { timeout: 15_000 });

    // A page that needs an account opens the way to one.
    await b.goto('/messages');
    await expect(b.getByRole('heading', { name: 'Create your account' })).toBeVisible({ timeout: 15_000 });
  } finally { await a.context().close(); await b.context().close(); }
});
