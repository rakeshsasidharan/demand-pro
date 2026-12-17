import type { Page } from '@playwright/test';
import { expect, openShell, test } from './support/test';

const STORAGE_KEY = 'demandpro-theme';

const isDark = (page: Page) =>
  page.evaluate(() => document.documentElement.classList.contains('dark'));

async function chooseTheme(page: Page, label: 'Light' | 'Dark' | 'System'): Promise<void> {
  await page.getByRole('button', { name: 'ada@example.test Admin' }).click();
  await page.getByRole('menuitemradio', { name: label }).click();
}

test.describe('theme', () => {
  test.describe('system preference', () => {
    test.use({ colorScheme: 'dark' });

    test('System follows a dark operating system', async ({ page }) => {
      await openShell(page);
      expect(await isDark(page)).toBe(true);
      await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
    });
  });

  test('System follows a light operating system', async ({ page }) => {
    await openShell(page);
    expect(await isDark(page)).toBe(false);
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  });

  test('Light, Dark and System are chosen in the user menu and change the page colours', async ({
    page,
  }) => {
    await openShell(page);
    const lightBackground = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    );
    await chooseTheme(page, 'Dark');
    expect(await isDark(page)).toBe(true);
    const darkBackground = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    );
    expect(darkBackground).not.toBe(lightBackground);
    await chooseTheme(page, 'Light');
    expect(await isDark(page)).toBe(false);
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
      lightBackground,
    );
    await chooseTheme(page, 'System');
    expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY)).toBe('system');
  });

  test('the choice persists across reloads', async ({ page }) => {
    await openShell(page);
    await chooseTheme(page, 'Dark');
    expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY)).toBe('dark');
    await page.reload();
    await expect(page.locator('[data-slot="sidebar"]')).toBeVisible();
    expect(await isDark(page)).toBe(true);
    await chooseTheme(page, 'Light');
    await page.reload();
    await expect(page.locator('[data-slot="sidebar"]')).toBeVisible();
    expect(await isDark(page)).toBe(false);
  });

  test('a saved choice wins over the operating system', async ({ page }) => {
    await page.addInitScript((key) => localStorage.setItem(key, 'light'), STORAGE_KEY);
    await page.emulateMedia({ colorScheme: 'dark' });
    await openShell(page);
    expect(await isDark(page)).toBe(false);
  });

  test('the dark class is set before first paint, so the page never flashes', async ({ page }) => {
    await page.addInitScript((key) => localStorage.setItem(key, 'dark'), STORAGE_KEY);
    // Hold the application bundle: whatever is on screen meanwhile is what a visitor sees first.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/assets/*.js', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto('/', { waitUntil: 'commit' });
    await page.waitForFunction(() => document.documentElement !== null && document.body !== null);
    expect(await isDark(page)).toBe(true);
    expect(await page.locator('#root').innerHTML()).toBe('');
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(
      'dark',
    );
    release();
    await expect(page.locator('[data-slot="sidebar"]')).toBeVisible();
    expect(await isDark(page)).toBe(true);
  });
});
