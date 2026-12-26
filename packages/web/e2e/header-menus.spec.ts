import { test, expect } from '@playwright/test';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires live route capabilities and leaderboard');

test('hover shortcuts open a puzzle and keyboard navigation switches leaderboard pool',async({page})=>{
  await page.goto('/');
  await expect(page.locator('.home-seeks + #training-hub')).toBeVisible();
  await page.locator('.nav [data-route=courses]').hover();
  const lessons=page.locator('#shortcuts-courses');
  await expect(lessons).toBeVisible();
  await expect(lessons.getByRole('group')).toHaveCount(4);
  await expect(lessons.getByRole('group',{name:'For fun'}).getByRole('button')).toHaveText([/Solo chess/,/Guess the rating/]);
  await lessons.getByRole('button',{name:'Daily puzzle'}).click();
  await expect(page.locator('#training-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  const scores=page.locator('.nav [data-route=leaderboard]');
  await scores.focus();
  await scores.press('ArrowDown');
  await expect(page.locator('#shortcuts-leaderboard button').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#shortcuts-leaderboard')).toBeHidden();
  await scores.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(page.locator('#leaderboard-speed-select')).toHaveValue('rapid');
});

test.describe('touch shortcuts',()=>{
  test.use({hasTouch:true,viewport:{width:360,height:640}});
  test('Arabic menu stays in view and leaves direct links usable',async({page})=>{
    await page.goto('/');
    await page.tap('#open-settings');
    await page.selectOption('#locale-select','ar');
    await page.tap('.settings-title button');
    // One row, for a guest too: there the settings wait in the menu beside the offer of an account.
    const headerHeight=()=>page.locator('.topbar').evaluate(el=>el.getBoundingClientRect().height);
    expect(await headerHeight()).toBeLessThan(80);
    await page.evaluate(()=>{ document.getElementById('auth-join')!.hidden=false; });
    expect(await headerHeight()).toBeLessThan(80);
    await expect(page.locator('#main-nav')).toBeHidden();
    await page.tap('#nav-menu');
    await expect(page.locator('#open-settings')).toBeVisible();
    await page.tap('[aria-controls=shortcuts-courses]');
    const panel=page.locator('#shortcuts-courses');
    await expect(panel).toBeVisible();
    expect(await panel.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return r.x>=0 && r.y>=0 && r.right<=innerWidth && r.bottom<=innerHeight;
    })).toBeTruthy();
    await expect(panel.locator('button').first()).toHaveText(/تدريب اليوم/);
    await page.tap('.nav [data-route=courses]');
    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(/\/courses$/);
    await expect(page.locator('#main-nav')).toBeHidden();
    await expect(page.locator('#nav-menu')).toHaveAttribute('aria-expanded','false');
    await page.tap('#nav-menu');
    await expect(page.locator('#main-nav')).toBeVisible();
    await page.tap('.topbar .brand');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('#main-nav')).toBeHidden();
  });
});
