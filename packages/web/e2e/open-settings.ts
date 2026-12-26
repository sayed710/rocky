import type { Page } from '@playwright/test';

export async function openSettings(page: Page): Promise<void> {
  if (!(await page.locator('#site-settings').isVisible())) {
    const button = page.locator('#open-settings');
    // On a phone it waits in the menu while the header offers to sign in.
    if (!(await button.isVisible())) await page.locator('#nav-menu').click();
    await button.click();
  }
}
