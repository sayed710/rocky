import type { Page } from '@playwright/test';

export async function openSettings(page: Page): Promise<void> {
  if (!(await page.locator('#site-settings').isVisible())) {
    await page.locator('#open-settings').click();
  }
}
