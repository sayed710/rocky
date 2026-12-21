import { test, expect } from '@playwright/test';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires live route capabilities and leaderboard');

test('hover shortcuts open a puzzle and keyboard navigation switches leaderboard pool',async({page})=>{
  await page.goto('/');
  await expect(page.locator('.home-seeks + #training-hub')).toBeVisible();
  await page.locator('.nav [data-route=courses]').hover();
  const lessons=page.locator('#shortcuts-courses');
  await expect(lessons).toBeVisible();
  await lessons.locator('button').first().click();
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
    await page.tap('[aria-controls=shortcuts-courses]');
    const panel=page.locator('#shortcuts-courses');
    await expect(panel).toBeVisible();
    expect(await panel.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return r.x>=0 && r.y>=0 && r.right<=innerWidth && r.bottom<=innerHeight;
    })).toBeTruthy();
    await expect(panel.locator('button').first()).toHaveText(/لغز اليوم/);
    await page.tap('.nav [data-route=courses]');
    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(/\/courses$/);
  });
});
