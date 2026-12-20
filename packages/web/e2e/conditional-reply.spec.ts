import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires the game server');
test('a private daily reply survives reload and plays with its author offline', async ({browser})=>{
  const white=await browser.newPage();
  const black=await browser.newPage();
  try {
    for(const page of [white,black]){
      const handle='reply'+randomUUID().slice(0,8);
      const response=await page.request.post('/v1/auth/register',{data:{
        handle,email:handle+'@example.test',password:'test-password-123',
      }});
      expect(response.ok()).toBe(true);
      const userId=(await response.json()).user.id;
      await page.addInitScript(session=>localStorage.setItem('gambit-session',JSON.stringify(session)),{handle,userId});
      await page.goto('/');
      await expect(page.locator('#auth-logout')).toBeVisible();
    }
    await white.click('#create-seek');
    await white.locator('label:has(input[name=cg-time][value=daily])').click();
    await white.locator('label:has(input[name=cg-color][value=white])').click();
    await white.click('.cg-submit');
    const id=await white.locator('.seek-row-own').getAttribute('data-seek-id');
    await black.reload();
    await black.locator(`.seek-row[data-seek-id="${id}"] .seek-accept`).click();
    await black.waitForURL(/\/game\/.+/);
    await white.goto(black.url());
    await expect(white.locator('#status')).toHaveText(/your move/i);
    await expect(white.locator('#daily-reply')).toBeHidden();
    const panel=black.locator('#daily-reply');
    await panel.locator('summary').click();
    await panel.locator('[name=expected]').fill('e2e4');
    await panel.locator('[name=reply]').fill('e7e5');
    await panel.locator('[type=submit]').click();
    await expect(panel.getByRole('status')).toHaveText('Reply saved');
    await panel.getByRole('button',{name:'Clear all'}).click();
    await expect(panel.getByRole('status')).toHaveText('No saved reply');
    await panel.locator('summary').click();
    await panel.locator('summary').click();
    await panel.locator('[name=expected]').fill('e2e4');
    await panel.locator('[name=reply]').fill('e7e5');
    await panel.locator('[type=submit]').click();
    await expect(panel.getByRole('status')).toHaveText('Reply saved');
    await black.reload();
    await panel.locator('summary').click();
    await expect(panel.locator('[name=reply]')).toHaveValue('e7e5');
    const saveOption=async(move:string,reply:string)=>{
      await panel.locator('[name=expected]').fill(move);
      await panel.locator('[name=reply]').fill(reply);
      await panel.locator('[type=submit]').click();
      await expect(panel.getByText(move+' → '+reply,{exact:true})).toBeVisible();
    };
    await saveOption('d2d4','d7d5');
    await panel.getByText('d2d4 → d7d5').click();
    await expect(panel.locator('[name=expected]')).toHaveValue('d2d4');
    await saveOption('d2d4','g8f6');
    await expect(panel.locator('li')).toHaveCount(2);
    await panel.getByRole('button',{name:'Remove d2d4'}).click();
    await expect(panel.locator('li')).toHaveCount(1);
    await saveOption('d2d4','d7d5');
    await black.reload();
    await panel.locator('summary').click();
    await expect(panel.locator('li')).toHaveCount(2);
    await expect(panel.locator('li').last()).toContainText('e2e4 → e7e5');
    await black.goto('/');
    await white.locator('#board [data-square=e2]').click();
    await white.locator('#board [data-square=e4]').click();
    await expect(white.locator('#board [data-square=e5] .cb-piece')).toBeVisible();
    await expect(white.locator('#status')).toHaveText(/your move/i);
  } finally {
    await white.close();
    await black.close();
  }
});
