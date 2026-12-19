import type { Locator, Page } from '@playwright/test';
import { expect, openShell, setSidebarCookie, test } from './support/test';
import { scrollBudget, scrollBudgetViolations } from './support/scroll_budget';

const GRID = '/worksheets/30';

function grid(page: Page): Locator {
  return page.getByRole('grid', { name: 'Worksheet' });
}

async function openGrid(page: Page): Promise<void> {
  await setSidebarCookie(page, false);
  await openShell(page, GRID);
  await expect(grid(page)).toBeVisible();
  // Values have arrived once a cell shows a number.
  await expect(page.getByRole('gridcell', { name: /: [\d,]+, editable$/ }).first()).toBeVisible();
}

const rowCount = (page: Page) => page.getByRole('row').count();

test.describe('worksheet grid', () => {
  test('draws a window of the rows and the headers of a large worksheet', async ({ page }) => {
    await openGrid(page);
    // About 4,000 rows exist, but only the visible ones and an overscan are in the DOM.
    expect(await rowCount(page)).toBeLessThan(80);
    await expect(grid(page)).toHaveAttribute('aria-rowcount', /^\d{4,}$/);
    await expect(
      page.getByRole('rowheader', { name: /^All products, Product Category, expanded$/ }),
    ).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Q1 2024' })).toBeVisible();
  });

  test('keeps the tree column frozen and the headers in place while scrolling', async ({
    page,
  }) => {
    await openGrid(page);
    const scroller = grid(page);
    const treeHeader = page.getByRole('columnheader', { name: 'Rows' });
    const before = await treeHeader.boundingBox();
    await scroller.evaluate((el) => {
      el.scrollTo({ left: 600, top: 40_000 });
    });
    await expect(page.getByRole('columnheader', { name: 'Q4 2027' })).toBeVisible();
    const after = await treeHeader.boundingBox();
    expect(after?.x).toBeCloseTo(before?.x ?? 0, 0);
    expect(after?.y).toBeCloseTo(before?.y ?? 0, 0);
    // A row far below the first screen has been drawn with its values, and the DOM stays small.
    await expect(page.getByRole('rowheader', { name: /^Item 1\d-\d+/ }).first()).toBeVisible();
    expect(await rowCount(page)).toBeLessThan(80);
    await expect(page.getByRole('gridcell', { name: /: [\d,]+, editable$/ }).first()).toBeVisible();
  });

  test('stays within the scrolling long-task budget in a 10 s trace', async ({ page }) => {
    test.setTimeout(60_000);
    await openGrid(page);
    await page.evaluate(() => {
      const longTasks: number[] = [];
      (window as unknown as { __longTasks: number[] }).__longTasks = longTasks;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTasks.push(entry.duration);
      }).observe({ entryTypes: ['longtask'] });
    });
    const scroller = grid(page);
    // A 10 s trace: 200 wheel-sized steps (140 px, with a sideways drift) 50 ms apart.
    for (let step = 1; step <= 200; step += 1) {
      await scroller.evaluate(
        (el, n) => el.scrollBy({ top: 140, left: n % 40 < 20 ? 24 : -24 }),
        step,
      );
      await page.waitForTimeout(50);
    }
    const longTasks = await page.evaluate(
      () => (window as unknown as { __longTasks: number[] }).__longTasks,
    );
    // Strict §12 budget locally, a regression tolerance on shared CI runners (#127).
    const budget = scrollBudget(process.env);
    expect(
      scrollBudgetViolations(longTasks, budget),
      `long tasks: ${longTasks.join(', ')}`,
    ).toEqual([]);
  });

  test('collapses and expands a member from its chevron', async ({ page }) => {
    await openGrid(page);
    const collapse = page.getByRole('button', { name: 'Collapse Category 1', exact: true });
    await collapse.click();
    await expect(page.getByRole('rowheader', { name: /^Item 1-1,/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Expand Category 1', exact: true }).click();
    await expect(page.getByRole('rowheader', { name: /^Item 1-1,/ })).toBeVisible();
  });

  test('selects a cell on click and shows read-only cells muted', async ({ page }) => {
    await openGrid(page);
    const cell = page.getByRole('gridcell', {
      name: /^Units for Item 1-1, Q1 2024: [\d,]+, editable$/,
    });
    await cell.click();
    await expect(cell).toHaveAttribute('aria-selected', 'true');
    await expect(cell).toBeFocused();
    await expect(
      page.getByRole('gridcell', { name: /^Price for Item 1-1, Q1 2024: .+, read-only$/ }),
    ).toHaveClass(/text-muted-foreground/);
  });
});

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [1280, 1024] as const) {
    test.describe(`grid at ${width}px in ${colorScheme} mode`, () => {
      test.use({ colorScheme, viewport: { width, height: 800 } });

      test('looks as designed', async ({ page }) => {
        await openGrid(page);
        await page.evaluate(() => document.fonts.ready);
        await page.mouse.move(width - 20, 20);
        await page.waitForTimeout(300);
        await expect(page).toHaveScreenshot(`worksheet-grid-${width}-${colorScheme}.png`);
      });
    });
  }
}
