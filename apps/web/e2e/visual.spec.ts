import type { Page } from '@playwright/test';
import { expect, openShell, setSidebarCookie, test } from './support/test';

/**
 * Screenshots of the shell in four states: expanded and collapsed, each in light and dark mode.
 * Baselines live in `e2e/__screenshots__` and are regenerated with `pnpm e2e:update` (see the
 * README), ideally in the CI image so that fonts match.
 */
async function settle(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Worksheets', level: 2 })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  // Let the sidebar width transition finish and move the pointer off any tooltip trigger.
  await page.mouse.move(900, 600);
  await page.waitForTimeout(300);
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`shell in ${colorScheme} mode`, () => {
    test.use({ colorScheme });

    test('expanded', async ({ page }) => {
      await setSidebarCookie(page, true);
      await openShell(page);
      await settle(page);
      await expect(page).toHaveScreenshot(`shell-expanded-${colorScheme}.png`);
    });

    test('collapsed', async ({ page }) => {
      await setSidebarCookie(page, false);
      await openShell(page);
      await settle(page);
      await expect(page).toHaveScreenshot(`shell-collapsed-${colorScheme}.png`);
    });
  });
}
