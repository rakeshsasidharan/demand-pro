import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, openShell, test, trigger } from './support/test';

/** Serious and critical violations, which are the ones that block people (UI spec 7). */
async function blockingViolations(
  page: Page,
  options: { disableRules?: string[]; exclude?: string[] } = {},
) {
  let builder = new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .disableRules(options.disableRules ?? []);
  for (const selector of options.exclude ?? []) {
    builder = builder.exclude(selector);
  }
  const results = await builder.analyze();
  return results.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      targets: violation.nodes.map((node) => `${node.target.join(' ')} ${node.html.slice(0, 240)}`),
    }));
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`${colorScheme} mode`, () => {
    test.use({ colorScheme });

    test('the app shell has no serious or critical violations', async ({ page }) => {
      await openShell(page);
      await expect(page.getByRole('heading', { name: 'Worksheets', level: 2 })).toBeVisible();
      expect(await blockingViolations(page)).toEqual([]);
    });

    test('the collapsed shell has no serious or critical violations', async ({ page }) => {
      await openShell(page);
      await trigger(page).click();
      await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute(
        'data-state',
        'collapsed',
      );
      // In the icon rail the group labels are faded out (opacity 0) for sighted users and stay in
      // the page for screen readers; axe still measures their contrast, which is meaningless.
      expect(
        await blockingViolations(page, { exclude: ['[data-slot="sidebar-group-label"]'] }),
      ).toEqual([]);
    });

    test('the user menu has no serious or critical violations', async ({ page }) => {
      await openShell(page);
      await page.getByRole('button', { name: 'ada@example.test Admin' }).click();
      await expect(page.getByRole('menu')).toBeVisible();
      // While a Radix menu is open it hides the rest of the page from assistive technology and
      // traps focus inside the menu, which axe reports as aria-hidden-focus. That rule is
      // checked on every other scan.
      expect(await blockingViolations(page, { disableRules: ['aria-hidden-focus'] })).toEqual([]);
    });

    test.describe('public pages', () => {
      test.use({ scenario: { kind: 'signed_out' } });

      for (const path of ['/signed-out', '/terms', '/privacy']) {
        test(`${path} has no serious or critical violations`, async ({ page }) => {
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
          expect(await blockingViolations(page)).toEqual([]);
        });
      }
    });
  });
}
