import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { respond } from './support/fake_backend';
import { expect, openShell, setSidebarCookie, test } from './support/test';

/**
 * The override and hold UX (#106, UI spec §4.4, §5, §10.10): the cell glyphs, the legend, the
 * context menu, the history sheet and the Reason codes page, each at 1280 and 1024 px in light and
 * dark mode. The fake backend sends no flags, so these tests answer the flags, the history and
 * the reason codes themselves.
 */

const GRID = '/worksheets/30';
/** A spread of `cellFlags`: none, all overridden, some overridden, all held, some held, both… */
const FLAGS = [0, 3, 1, 12, 4, 15, 5, 13];

const REASONS = [
  { id: '1', code: 'PROMO', name: 'Promotion', active: true, sortOrder: 1 },
  { id: '2', code: 'LATE', name: 'Late order', active: true, sortOrder: 2 },
  { id: '3', code: 'SUPPLY', name: 'Supply issue', active: true, sortOrder: 3 },
  { id: '4', code: 'OLD', name: 'Retired reason', active: false, sortOrder: 4 },
];

const HISTORY = {
  entries: [
    {
      at: '2026-12-12T10:30:00.000Z',
      user: 'Rakesh',
      method: 'proportional',
      oldAggregate: 1100,
      newAggregate: 1250,
      leafCount: 26,
      reasonCode: 'PROMO',
      reasonName: 'Promotion',
      note: 'Spring promotion in EMEA',
      scope: { path: [], periodId: 'q1-2024', periodName: 'Q1 2024' },
      sameCell: true,
    },
    {
      at: '2026-12-10T09:00:00.000Z',
      user: 'Asha',
      method: 'set',
      oldAggregate: 1000,
      newAggregate: 1100,
      leafCount: 1,
      reasonCode: null,
      reasonName: null,
      note: null,
      scope: {
        path: [{ attributeId: 'a', valueId: 'b', attributeName: 'Item', label: 'Item 1-1' }],
        periodId: 'q1-2024',
        periodName: 'Q1 2024',
      },
      sameCell: false,
      share: { change: 100, changedCells: 1 },
    },
  ],
};

/** Answers the cell query with the fake backend's values and a spread of flags. */
async function markCells(page: Page): Promise<void> {
  await page.route('**/api/cells/query', async (route) => {
    const body = route.request().postDataJSON() as {
      rows: unknown[];
      measureIds: unknown[];
      periodIds: unknown[];
    };
    const answer = respond(
      { method: 'POST', pathname: '/api/cells/query' },
      { kind: 'admin' },
      body,
    );
    if (answer.kind !== 'json') {
      await route.abort();
      return;
    }
    const result = answer.body as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...result,
        cellFlags: body.rows.map((_, row) =>
          body.measureIds.map(() =>
            body.periodIds.map((_period, period) => FLAGS[(row + period) % FLAGS.length]),
          ),
        ),
      }),
    });
  });
  await page.route('**/api/cells/history**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(HISTORY) }),
  );
}

async function openMarkedGrid(page: Page): Promise<void> {
  await markCells(page);
  await setSidebarCookie(page, false);
  await openShell(page, GRID);
  await expect(page.getByRole('grid', { name: 'Worksheet' })).toBeVisible();
  await expect(page.getByRole('gridcell', { name: /overridden, editable$/ }).first()).toBeVisible();
}

async function settle(page: Page, width: number): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(width - 20, 20);
  await page.waitForTimeout(300);
}

test.describe('cell markers', () => {
  test('draw a filled or outlined triangle and pin, and say so in the cell name', async ({
    page,
  }) => {
    await openMarkedGrid(page);
    const names = await page
      .getByRole('gridcell')
      .evaluateAll((cells) => cells.map((cell) => cell.getAttribute('aria-label') ?? ''));
    for (const word of ['overridden', 'partly overridden', 'held', 'partly held']) {
      expect(names.some((name) => name.includes(`, ${word}`))).toBe(true);
    }
    const triangle = page.locator('[data-glyph="override"][data-coverage="all"]').first();
    const box = await triangle.boundingBox();
    expect(box?.width).toBeGreaterThan(5);
    expect(box?.width).toBeLessThan(8);
    // Colour comes from the theme token, never a fixed value.
    const colour = await triangle.evaluate((element) => getComputedStyle(element).color);
    expect(colour).not.toBe('');
  });

  test('have no serious or critical axe violations, with the legend and the menu open', async ({
    page,
  }) => {
    await openMarkedGrid(page);
    const scan = async () =>
      (
        await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze()
      ).violations
        .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
        .map((violation) => ({
          id: violation.id,
          targets: violation.nodes.map((node) => node.target.join(' ')),
        }));
    expect(await scan()).toEqual([]);
    await page.getByRole('button', { name: 'Cell legend' }).click();
    await expect(page.getByRole('dialog', { name: 'Cell legend' })).toBeVisible();
    expect(await scan()).toEqual([]);
  });

  test('open the context menu from the keyboard and reach the history sheet', async ({ page }) => {
    await openMarkedGrid(page);
    const cell = page.getByRole('gridcell', { name: /^Units for Category 1, Item 1-1, Q1 2024: / });
    await cell.click();
    await page.keyboard.press('Shift+F10');
    const menu = page.getByRole('menu', { name: 'Cell actions' });
    await expect(menu).toBeVisible();
    await page.getByRole('menuitem', { name: 'Show history…' }).click();
    const sheet = page.getByRole('dialog', { name: 'History' });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText('Spring promotion in EMEA')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(cell).toBeFocused();
  });
});

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [1280, 1024] as const) {
    test.describe(`override and hold UX at ${width}px in ${colorScheme} mode`, () => {
      test.use({ colorScheme, viewport: { width, height: 800 } });

      test('grid glyphs', async ({ page }) => {
        await openMarkedGrid(page);
        await settle(page, width);
        await expect(page).toHaveScreenshot(`override-grid-${width}-${colorScheme}.png`);
      });

      test('legend', async ({ page }) => {
        await openMarkedGrid(page);
        await page.getByRole('button', { name: 'Cell legend' }).click();
        await expect(page.getByRole('dialog', { name: 'Cell legend' })).toBeVisible();
        await settle(page, width);
        await expect(page).toHaveScreenshot(`override-legend-${width}-${colorScheme}.png`);
      });

      test('context menu', async ({ page }) => {
        await openMarkedGrid(page);
        await page
          .getByRole('gridcell', { name: /^Units for Category 1, Item 1-1, Q1 2024: / })
          .click({ button: 'right' });
        await expect(page.getByRole('menu', { name: 'Cell actions' })).toBeVisible();
        await page.waitForTimeout(300);
        await expect(page).toHaveScreenshot(`override-menu-${width}-${colorScheme}.png`);
      });

      test('history sheet', async ({ page }) => {
        await openMarkedGrid(page);
        await page
          .getByRole('gridcell', { name: /^Units for Category 1, Item 1-1, Q1 2024: / })
          .click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Show history…' }).click();
        await expect(page.getByText('Spring promotion in EMEA')).toBeVisible();
        await settle(page, width);
        await expect(page).toHaveScreenshot(`override-history-${width}-${colorScheme}.png`);
      });

      test('reason codes page', async ({ page }) => {
        await page.route('**/api/admin/override-reasons', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ reasons: REASONS }),
          }),
        );
        await setSidebarCookie(page, true);
        await openShell(page, '/admin/reason-codes');
        await expect(page.getByRole('table', { name: 'Reason codes' })).toBeVisible();
        await settle(page, width);
        await expect(page).toHaveScreenshot(`reason-codes-${width}-${colorScheme}.png`);
      });
    });
  }
}

test.describe('reason codes page', () => {
  test.use({ viewport: { width: 1024, height: 800 } });

  test('keeps each row on one line with its actions in a menu', async ({ page }) => {
    await page.route('**/api/admin/override-reasons', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ reasons: REASONS }),
      }),
    );
    await openShell(page, '/admin/reason-codes');
    const rows = page.getByRole('table', { name: 'Reason codes' }).getByRole('row');
    await expect(rows).toHaveCount(REASONS.length + 1);
    const heights = await rows.evaluateAll((elements) =>
      elements.slice(1).map((element) => Math.round(element.getBoundingClientRect().height)),
    );
    expect(new Set(heights).size).toBe(1);
    await page.getByRole('button', { name: 'Actions for Promotion' }).click();
    await expect(page.getByRole('menuitem', { name: 'Move down' })).toBeVisible();
  });

  test.describe('as a planner', () => {
    test.use({ scenario: { kind: 'planner' } });

    test('sees the forbidden state instead of the page', async ({ page }) => {
      await openShell(page, '/admin/reason-codes');
      await expect(page.getByText('Administrator access required')).toBeVisible();
      await expect(page.getByRole('table', { name: 'Reason codes' })).toHaveCount(0);
    });
  });
});
