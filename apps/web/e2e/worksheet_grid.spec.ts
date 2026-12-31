import AxeBuilder from '@axe-core/playwright';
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
    // About 6,000 rows exist, but only the visible ones and an overscan are in the DOM.
    expect(await rowCount(page)).toBeLessThan(80);
    await expect(grid(page)).toHaveAttribute('aria-rowcount', /^\d{4,}$/);
    await expect(page.getByRole('rowheader', { name: 'All, expanded', exact: true })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Q1 2024' })).toBeVisible();
    // Each group row names its dimension and attribute, and shows the attribute as a badge.
    const category = page.getByRole('rowheader', {
      name: 'Category 1, Product Category, expanded',
    });
    await expect(category).toBeVisible();
    await expect(category.getByText('Category', { exact: true })).toBeVisible();
    const item = page.getByRole('rowheader', { name: 'Item 1-1, Product Item', exact: true });
    await expect(item).toBeVisible();
    await expect(item.getByText('Item', { exact: true })).toBeVisible();
    // The item's measures sit right under it.
    await expect(
      page.getByRole('gridcell', { name: /^Units for Category 1, Item 1-1, Q1 2024: / }),
    ).toBeVisible();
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

  test('collapses and expands a group row from its chevron', async ({ page }) => {
    await openGrid(page);
    const collapse = page.getByRole('button', { name: 'Collapse Category 1', exact: true });
    await collapse.click();
    await expect(page.getByRole('rowheader', { name: /^Item 1-1,/ })).toHaveCount(0);
    // The collapsed category shows its measures, with no extra All row.
    await expect(
      page.getByRole('gridcell', { name: /^Units for Category 1, Q1 2024: [\d,]+, editable$/ }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Expand Category 1', exact: true }).click();
    await expect(page.getByRole('rowheader', { name: /^Item 1-1,/ })).toBeVisible();
  });

  test('expands a period from its chevron when the bands below it are empty (#205)', async ({
    page,
  }) => {
    await openGrid(page);
    const depth = page.getByRole('combobox', { name: 'Time depth' });
    await depth.click();
    await page.getByRole('option', { name: 'Year', exact: true }).click();
    await expect(depth).toHaveText('Year');
    await expect(page.getByRole('columnheader', { name: /^Q1 2024/ })).toHaveCount(0);
    // A year spans the empty quarter band below it; the click must still reach its chevron.
    await page.getByRole('button', { name: 'Expand 2024', exact: true }).click();
    await expect(page.getByRole('columnheader', { name: /^Q1 2024/ })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: /^Q1 2025/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Collapse 2024', exact: true }).click();
    await expect(page.getByRole('columnheader', { name: /^Q1 2024/ })).toHaveCount(0);
  });

  test('selects a cell on click and shows read-only cells muted', async ({ page }) => {
    await openGrid(page);
    const cell = page.getByRole('gridcell', {
      name: /^Units for Category 1, Item 1-1, Q1 2024: [\d,]+, editable$/,
    });
    await cell.click();
    await expect(cell).toHaveAttribute('aria-selected', 'true');
    await expect(cell).toBeFocused();
    await expect(
      page.getByRole('gridcell', {
        name: /^Price for Category 1, Item 1-1, Q1 2024: .+, read-only$/,
      }),
    ).toHaveClass(/text-muted-foreground/);
  });
});

/** What has the keyboard: its role, its accessible name and the row it belongs to. */
async function focused(page: Page) {
  return page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    return {
      role: element?.getAttribute('role') ?? null,
      name: element?.getAttribute('aria-label') ?? element?.textContent?.trim() ?? null,
      row: element?.dataset['rowKey'] ?? null,
    };
  });
}

test.describe('worksheet grid keyboard (tech spec §10.7)', () => {
  test('walks the tree column and the value cells, expanding and collapsing on the way', async ({
    page,
  }) => {
    await openGrid(page);
    // The grid is one tab stop after the toolbar; it starts on the first row.
    await page.getByRole('button', { name: 'Keyboard shortcuts' }).focus();
    await page.keyboard.press('Tab');
    expect(await focused(page)).toMatchObject({
      role: 'rowheader',
      name: 'All, expanded',
    });
    await page.keyboard.press('ArrowDown');
    const category = page.getByRole('rowheader', { name: /^Category 1, / });
    await expect(category).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(category).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('rowheader', { name: /^Item 1-1,/ })).toHaveCount(0);
    await page.keyboard.press('Enter');
    await expect(category).toHaveAttribute('aria-expanded', 'true');
    await expect(category).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('rowheader', { name: /^Item 1-1,/ })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    expect(await focused(page)).toMatchObject({ role: 'rowheader', name: 'Units' });
    await page.keyboard.press('ArrowRight');
    const first = page.getByRole('gridcell', {
      name: /^Units for Category 1, Item 1-1, Q1 2024: /,
    });
    await expect(first).toBeFocused();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    // The focus ring shows on keyboard focus.
    const ring = await first.evaluate((element) => getComputedStyle(element).boxShadow);
    expect(ring).not.toBe('none');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByRole('gridcell', { name: /^Price for Category 1, Item 1-1, Q2 2024: / }),
    ).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(
      page.getByRole('gridcell', { name: /^Price for Category 1, Item 1-1, Q1 2024: / }),
    ).toBeFocused();

    // Alt+← collapses the year the quarter sits in; Alt+→ opens it again on its first quarter.
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(
      page.getByRole('gridcell', { name: /^Price for Category 1, Item 1-1, 2024: / }),
    ).toBeFocused();
    await expect(page).toHaveURL(/\/worksheets\/30$/);
    await page.keyboard.press('Alt+ArrowRight');
    await expect(
      page.getByRole('gridcell', { name: /^Price for Category 1, Item 1-1, Q1 2024: / }),
    ).toBeFocused();
    // Alt+↑ collapses the category of the row; the focus follows to the category's row.
    await page.keyboard.press('Alt+ArrowUp');
    await expect(
      page.getByRole('gridcell', { name: /^Price for Category 1, Q1 2024: / }),
    ).toBeFocused();
    await page.keyboard.press('Alt+ArrowDown');
    await expect(
      page.getByRole('gridcell', { name: /^Price for Category 1, Item 1-1, Q1 2024: / }),
    ).toBeFocused();
  });

  test('keeps the focused cell in view while paging and jumping to the ends', async ({ page }) => {
    await openGrid(page);
    await page
      .getByRole('gridcell', { name: /^Units for Category 1, Item 1-1, Q1 2024: / })
      .click();
    for (let step = 0; step < 5; step += 1) {
      await page.keyboard.press('PageDown');
    }
    const paged = page.locator(':focus');
    await expect(paged).toHaveAttribute('role', 'gridcell');
    await expect(paged).toBeInViewport();
    await page.keyboard.press('Control+End');
    const last = page.getByRole('gridcell', {
      name: /^Price for Category 50, Item 50-40, Q4 2027: /,
    });
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport();
    await page.keyboard.press('Control+Home');
    const start = page.getByRole('gridcell', {
      name: /^Units for Category 1, Item 1-1, Q1 2024: /,
    });
    await expect(start).toBeFocused();
    await expect(start).toBeInViewport();
    // Tab past the last cell of the grid leaves it.
    await page.keyboard.press('Control+End');
    await expect(last).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('[role="grid"] :focus')).toHaveCount(0);
  });

  test('documents the keys in the keyboard shortcuts popover', async ({ page }) => {
    await openGrid(page);
    await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(help).toBeVisible();
    await expect(
      help.getByText('Expand the row, or collapse the nearest expanded row above'),
    ).toBeVisible();
    await expect(help.getByText('Collapse, or move to the parent')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
  });

  test('has no serious or critical axe violations, with focus in the grid and the help open', async ({
    page,
  }) => {
    await openGrid(page);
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
    await page
      .getByRole('gridcell', { name: /^Units for Category 1, Item 1-1, Q1 2024: / })
      .click();
    await page.keyboard.press('ArrowLeft');
    expect(await scan()).toEqual([]);
    await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
    expect(await scan()).toEqual([]);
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
