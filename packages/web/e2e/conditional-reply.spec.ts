import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires the game server');
test('daily vacation and a private multi-turn line survive reload and offline play', async ({browser})=>{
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
    await expect(black.locator('#auth-logout')).toBeVisible();
    await black.locator(`.seek-row[data-seek-id="${id}"] .seek-accept`).click();
    await black.waitForURL(/\/game\/.+/);
    await white.waitForURL(black.url());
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
    await panel.getByText('e2e4 → e7e5').click();
    const tail=panel.locator('[name=continuation]');
    await tail.fill('g1f3');
    await panel.locator('[type=submit]').click();
    await expect(panel.getByRole('status')).toContainText('legal');
    await tail.fill('g1f3 b8c6 f1c4 g8f6 | g1f3 b8c6 f1c4 f8c5');
    await panel.locator('[type=submit]').click();
    await expect(panel.getByRole('status')).toContainText('legal');
    await tail.fill('g1f3 b8c6 f1c4 g8f6 | g1f3 b8c6 f1b5 a7a6 | d2d4 e5d4');
    await panel.locator('[type=submit]').click();
    await expect(panel.getByText('e2e4 → e7e5 → g1f3 → b8c6 → f1c4 → g8f6')).toBeVisible();
    await expect(black.locator('#daily-vacation')).toBeHidden();
    await white.locator('#daily-vacation summary').click();
    await white.click('#start-vacation');
    for(const page of [white,black])await expect(page.locator('#vacation-status')).toBeVisible();
    await white.reload();
    await expect(white.locator('#vacation-status')).toBeVisible();
    await expect(white.locator('#daily-vacation')).toBeHidden();
    await black.goto('/');
    await white.locator('#board [data-square=e2]').click();
    await white.locator('#board [data-square=e4]').click();
    await expect(white.locator('#board [data-square=e5] .cb-piece')).toBeVisible();
    await expect(white.locator('#status')).toHaveText(/your move/i);
    await expect(white.locator('#vacation-status')).toBeHidden();
    await expect(white.locator('#daily-vacation')).toBeHidden();
    for(const [from,to,response] of [['g1','f3','c6'],['f1','b5','a6']] as const){
      await white.locator('#board [data-square='+from+']').click();
      await white.locator('#board [data-square='+to+']').click();
      await expect(white.locator('#board [data-square='+response+'] .cb-piece')).toBeVisible();
    }
    await black.goto(white.url());
    await panel.locator('summary').click();
    await expect(panel.getByRole('status')).toHaveText('No saved reply');
  } finally {
    await white.close();
    await black.close();
  }
});

test('settings pause both an active and an upcoming daily turn for one account',async({browser})=>{
  const account=await browser.newPage();
  const other=await browser.newPage();
  const third=await browser.newPage();
  try{
    for(const page of [account,other,third]){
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

    const startGame=async(white:typeof account,black:typeof account)=>{
    await white.click('#create-seek');
    await white.locator('label:has(input[name=cg-time][value=daily])').click();
    await white.locator('label:has(input[name=cg-color][value=white])').click();
    await white.click('.cg-submit');
    const id=await white.locator('.seek-row-own').getAttribute('data-seek-id');
    await black.reload();
    await expect(black.locator('#auth-logout')).toBeVisible();
    await black.locator(`.seek-row[data-seek-id="${id}"] .seek-accept`).click();
    await black.waitForURL(/\/game\/.+/);
    // The creator's lobby opens the game by itself; navigating there too would interrupt it.
    await white.waitForURL(black.url());
    await expect(white.locator('#status')).toHaveText(/your move/i);

      return white.url();
    };
    const first=await startGame(account,other);
    await account.goto('/');
    const second=await startGame(third,account);
    await account.click('#open-settings');
    await account.route('**/v1/me/daily-vacation',route=>route.abort(),{times:1});
    await account.locator('#account-vacation summary').click();
    const balance=account.locator('#vacation-balance');
    await expect(balance).toContainText(' 7',{timeout:12000});
    await account.click('#account-away');
    const status=account.locator('#account-vacation [role=status]');
    await expect(status).toContainText('Paused 1');
    await expect(status).toContainText('Reserved 1');
    await expect(balance).toContainText(' 6 ·');
    await expect(account.locator('#account-away')).toBeDisabled();
    await account.keyboard.press('Escape');
    await expect(other.locator('#vacation-status')).toBeVisible({timeout:15000});
    await account.goto(first);
    await expect(account.locator('#vacation-status')).toBeVisible({timeout:15000});
    await account.goto(second);
    await expect(account.locator('#vacation-status')).toBeHidden();
    await third.locator('#board [data-square=e2]').click();
    await third.locator('#board [data-square=e4]').click();
    await expect(account.locator('#vacation-status')).toBeVisible({timeout:15000});
    await expect(account.locator('#daily-vacation')).toBeHidden();
    await account.reload();
    await expect(account.locator('#vacation-status')).toBeVisible();
    await Promise.all([account.goto('/'),other.goto('/')]);
    await expect(account.locator('#auth-logout')).toBeVisible();
    await startGame(account,other);
    await expect(account.locator('#vacation-status')).toBeVisible();
    await expect(other.locator('#vacation-status')).toBeVisible();
    await Promise.all([account.goto('/'),third.goto('/')]);
    await expect(third.locator('#auth-logout')).toBeVisible();
    await startGame(third,account);
    await expect(account.locator('#vacation-status')).toBeHidden();
    await third.locator('#board [data-square=d2]').click();
    await third.locator('#board [data-square=d4]').click();
    await expect(account.locator('#vacation-status')).toBeVisible();
    await account.reload();
    await account.click('#open-settings');
    await account.locator('#account-vacation summary').click();
    await expect(balance).toContainText(' 6 ·');
    await expect(account.locator('#account-away')).toBeDisabled();
  }finally{
    await Promise.all([account.close(),other.close(),third.close()]);
  }
});
