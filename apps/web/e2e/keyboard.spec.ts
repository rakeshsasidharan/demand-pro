import { expect, openShell, test, trigger } from './support/test';

test.describe('keyboard', () => {
  test('the trigger, sidebar items and user menu are reachable in a sensible order', async ({
    page,
  }) => {
    await openShell(page);
    // The environment badge loads on its own; wait for it so the logo's name is complete.
    await expect(page.getByTestId('environment-badge')).toHaveText('dev');
    const order: string[] = [];
    for (let step = 0; step < 14; step += 1) {
      await page.keyboard.press('Tab');
      order.push(
        await page.evaluate(() => {
          const element = document.activeElement;
          return (
            element?.getAttribute('aria-label') ??
            ((element as HTMLElement | null)?.innerText ?? '').trim().replace(/\s+/g, ' ')
          );
        }),
      );
    }
    // Sidebar first (logo, the Admin group, then Planning with its sublinks, account menu), then
    // the top bar.
    expect(order.slice(0, 11)).toEqual([
      'DemandPro dev',
      'Dimensions',
      'Time',
      'Cubes',
      'Measures',
      'Worksheets',
      'All worksheets',
      'Manage worksheets',
      'Scenarios',
      'All scenarios',
      'New scenario',
    ]);
    expect(order).toContain('A ada@example.test Admin');
    // The trigger's screen-reader label comes from the shadcn registry.
    expect(order).toContain('Toggle Sidebar');
    expect(order.indexOf('A ada@example.test Admin')).toBeLessThan(order.indexOf('Toggle Sidebar'));
  });

  test('keeps a visible focus ring on the sidebar items and the trigger', async ({ page }) => {
    await openShell(page);
    const targets = [
      page.getByRole('link', { name: 'Dimensions' }),
      trigger(page),
      page.getByRole('button', { name: 'ada@example.test Admin' }),
    ];
    for (const target of targets) {
      await target.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(target).toBeFocused();
      const ring = await target.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          outlineWidth: Number.parseFloat(style.outlineWidth),
          outlineStyle: style.outlineStyle,
          boxShadow: style.boxShadow,
        };
      });
      const visible =
        (ring.outlineStyle !== 'none' && ring.outlineWidth > 0) || ring.boxShadow !== 'none';
      expect(visible, 'the focused element shows an outline or a ring').toBe(true);
    }
  });

  test('operates the user menu from the keyboard: open, choose a theme, close with Escape', async ({
    page,
  }) => {
    await openShell(page);
    const account = page.getByRole('button', { name: 'ada@example.test Admin' });
    await account.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByText('Admin', { exact: true })).toBeVisible();
    // Radix moves focus into the menu a moment after it opens, so step with ArrowDown until the
    // wanted item has focus instead of counting key presses.
    const dark = menu.getByRole('menuitemradio', { name: 'Dark' });
    await expect(async () => {
      await page.keyboard.press('ArrowDown');
      await expect(dark).toBeFocused({ timeout: 250 });
    }).toPass({ timeout: 5000 });
    await page.keyboard.press('Space');
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(menu).toBeHidden();
    await expect(account).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(account).toBeFocused();
  });

  test('a sidebar link is activated with Enter', async ({ page }) => {
    await openShell(page);
    await page.getByRole('link', { name: 'Time' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/admin/time');
  });
});
