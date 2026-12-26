/** Continuing with Google (ADR-0189). The spec answers for accounts.google.com; our own server does the rest. */
import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires running backend');

/** From now on Google knows this browser as the person with these claims, or as nobody. */
async function signedInAtGoogle(page: Page, person: { readonly sub: string; readonly email: string } | null): Promise<void> {
  await page.unroute('**/v1/auth/google');
  // A redirect cannot be intercepted, so stop at our own answer, which says where it leads.
  await page.route('**/v1/auth/google', async (route) => {
    const answer = await route.fetch({ maxRedirects: 0 });
    const { origin, searchParams: asked } = new URL(answer.headers()['location']!);
    expect(origin).toBe('https://accounts.google.com');
    const back = new URL(asked.get('redirect_uri')!);
    back.searchParams.set('state', asked.get('state')!);
    if (person) back.searchParams.set('code', Buffer.from(JSON.stringify({ ...person, nonce: asked.get('nonce') })).toString('base64url'));
    else back.searchParams.set('error', 'access_denied');
    await route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(back.href)})</script>` });
  });
}

const person = (): { sub: string; email: string } => ({ sub: randomUUID(), email: `${randomUUID().slice(0, 8)}@gmail.com` });
const google = (page: Page) => page.getByRole('link', { name: 'Continue with Google' });

test('a newcomer chooses a name once, and after that Google is enough', async ({ page }) => {
  const handle = 'Goog' + randomUUID().slice(0, 8);
  await signedInAtGoogle(page, person());
  await page.goto('/');
  await google(page).click();
  const dialog = page.getByRole('dialog', { name: 'One last step' });
  const name = dialog.getByLabel('Your player name');
  await expect(name).toBeFocused({ timeout: 15_000 });
  expect(new URL(page.url()).search).toBe('');
  await name.fill('guest-me');
  await name.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('Someone else has that name. Try another one.');
  await name.fill(handle);
  await name.press('Enter');
  await expect(page.locator('#auth-status')).toHaveText('Signed in as ' + handle, { timeout: 15_000 });
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.locator('#auth-status')).toHaveText('Signed in as ' + handle, { timeout: 15_000 });

  await page.click('#auth-logout');
  await google(page).click();
  await expect(page.locator('#auth-status')).toHaveText('Signed in as ' + handle, { timeout: 15_000 });
  await expect(page.locator('#auth')).toBeHidden();
  expect(new URL(page.url()).search).toBe('');

  // There is no password to delete the account with, and the name is no secret.
  await page.goto('/profile');
  await page.click('#delete-account');
  const goodbye = page.getByRole('dialog', { name: 'Delete your account' });
  await goodbye.getByLabel('Your password').fill(handle);
  await goodbye.getByRole('button', { name: 'Delete my account' }).click();
  await expect(goodbye.getByRole('alert')).toContainText('no password yet', { timeout: 15_000 });
  await goodbye.getByRole('button', { name: 'Email me a link' }).click();
  await expect(goodbye.getByRole('status')).toContainText('We sent you a link', { timeout: 15_000 });
});

test('a guest keeps the name of nobody else and the games they played', async ({ page }) => {
  await signedInAtGoogle(page, person());
  await page.goto('/');
  await page.getByRole('button', { name: 'Play without an account' }).click();
  await expect(page.locator('#auth-status')).toHaveText(/^Guest-/, { timeout: 15_000 });
  await page.click('#play-bot');
  await page.locator('.pb-dialog button[type=submit]').click();
  await expect(page).toHaveURL(/\/game\//, { timeout: 15_000 });
  const game = new URL(page.url()).pathname;

  await page.goto('/');
  await page.getByRole('button', { name: 'Register' }).click();
  await google(page).click();
  const handle = 'Kept' + randomUUID().slice(0, 8);
  await page.getByLabel('Your player name').fill(handle);
  await page.getByRole('button', { name: 'Create my account' }).click();
  await expect(page.locator('#auth-status')).toHaveText('Signed in as ' + handle, { timeout: 15_000 });
  await page.goto('/profile');
  await expect(page.locator(`a[href^="${game}"]`).first()).toBeVisible({ timeout: 15_000 });
});

test('the page says what to do when Google does not lead in', async ({ page, request }) => {
  await signedInAtGoogle(page, null);
  await page.goto('/');
  await google(page).click();
  await expect(page.locator('#auth-error')).toHaveText('You were not signed in with Google. Try again.', { timeout: 15_000 });

  const { sub, email } = person();
  const registered = await request.post('/v1/auth/register', { data: { handle: 'Mail' + randomUUID().slice(0, 8), password: randomUUID() + 'Z!', email } });
  expect(registered.status()).toBe(201);
  await signedInAtGoogle(page, { sub, email });
  await google(page).click();
  await expect(page.locator('#auth-error')).toContainText('already belongs to an account here', { timeout: 15_000 });
  await page.reload();
  await expect(page.locator('#auth-error')).toHaveText('');
});
