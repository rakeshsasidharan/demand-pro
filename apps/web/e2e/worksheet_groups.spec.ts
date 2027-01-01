import type { Page } from '@playwright/test';
import { FAKE_LEAF_COUNT } from './support/fake_backend';
import { expect, openShell, setSidebarCookie, test } from './support/test';

/** Rows Category › Region: two dimensions. */
const TWO = '/worksheets/31';
/** Rows Category › Region › Channel: three dimensions. */
const THREE = '/worksheets/32';

async function open(page: Page, path: string): Promise<void> {
  await setSidebarCookie(page, false);
  await openShell(page, path);
  await expect(page.getByRole('grid', { name: 'Worksheet' })).toBeVisible();
  await expect(page.getByRole('gridcell', { name: /: [\d,]+, editable$/ }).first()).toBeVisible();
}

async function setRowDepth(page: Page, label: string): Promise<void> {
  const depth = page.getByRole('combobox', { name: 'Row depth' });
  await depth.click();
  await page.getByRole('option', { name: label, exact: true }).click();
  await expect(depth).toHaveText(label);
}

const rowHeader = (page: Page, name: string | RegExp) =>
  page.getByRole('rowheader', typeof name === 'string' ? { name, exact: true } : { name });

test.describe('worksheet rows grouped by attributes (D28)', () => {
  test('two dimensions: collapsed, expanded and partly collapsed', async ({ page }) => {
    await open(page, TWO);
    // The row depth starts at Category: each category is collapsed with its measures under it.
    await expect(page.getByRole('combobox', { name: 'Row depth' })).toHaveText('Category');
    await expect(rowHeader(page, 'All, expanded')).toBeVisible();
    await expect(rowHeader(page, 'Category 1, Product Category, collapsed')).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: /^Regional units for Category 1, Q1 2024: / }),
    ).toBeVisible();
    // The price is by product only, so it says it ignores the location rows (D15).
    await expect(page.getByRole('img', { name: /Location/ }).first()).toBeVisible();

    // Expanded: a Region row under each category, from the other dimension.
    await page.getByRole('button', { name: 'Expand all rows' }).click();
    await expect(page.getByRole('combobox', { name: 'Row depth' })).toHaveText('Region');
    const north = rowHeader(page, 'North, Location Region').first();
    await expect(north).toBeVisible();
    await expect(north.getByText('Region', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: /^Regional units for Category 1, North, Q1 2024: / }),
    ).toBeVisible();

    // Partly collapsed: Category 1 folds back over its regions, Category 2 keeps them.
    await page.getByRole('button', { name: 'Collapse Category 1', exact: true }).click();
    await expect(rowHeader(page, 'Category 1, Product Category, collapsed')).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: /^Regional units for Category 1, North, / }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('gridcell', { name: /^Regional units for Category 1, Q1 2024: / }),
    ).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: /^Regional units for Category 2, North, Q1 2024: / }),
    ).toBeVisible();
  });

  test('fully collapsed: the measures sit under All, with no extra row', async ({ page }) => {
    await open(page, TWO);
    await page.getByRole('button', { name: 'Collapse all rows' }).click();
    await expect(page.getByRole('combobox', { name: 'Row depth' })).toHaveText('All');
    await expect(rowHeader(page, 'All, collapsed')).toBeVisible();
    await expect(page.getByRole('rowheader', { name: /^Category / })).toHaveCount(0);
    await expect(
      page.getByRole('gridcell', { name: /^Regional units for All, Q1 2024: / }),
    ).toBeVisible();
    // One group row and its two measure rows, under the header rows.
    await expect(page.getByRole('rowheader')).toHaveCount(3);
  });

  test('three dimensions: every level shows its attribute and dimension', async ({ page }) => {
    await open(page, THREE);
    await setRowDepth(page, 'Channel');
    await expect(rowHeader(page, 'Category 1, Product Category, expanded')).toBeVisible();
    await expect(rowHeader(page, 'North, Location Region, expanded').first()).toBeVisible();
    const retail = rowHeader(page, 'Retail, Channel Channel').first();
    await expect(retail).toBeVisible();
    // The innermost attribute has no chevron.
    await expect(retail.getByRole('button')).toHaveCount(0);
    await expect(
      page.getByRole('gridcell', {
        name: /^Regional units for Category 1, North, Retail, Q1 2024: [\d,]+, editable$/,
      }),
    ).toBeVisible();
    // A middle level folds alone.
    await page.getByRole('button', { name: 'Collapse North' }).first().click();
    await expect(
      page.getByRole('gridcell', { name: /^Regional units for Category 1, North, Q1 2024: / }),
    ).toBeVisible();
    await expect(
      page.getByRole('gridcell', {
        name: /^Regional units for Category 1, South, Retail, Q1 2024: /,
      }),
    ).toBeVisible();
  });

  test('edits a grouped row: an aggregate spread over the path of its group', async ({
    page,
    backend,
  }) => {
    await open(page, TWO);
    await page.getByRole('button', { name: 'Expand all rows' }).click();
    const cell = page.getByRole('gridcell', {
      name: /^Regional units for Category 1, North, Q1 2024: [\d,]+, editable$/,
    });
    await cell.click();
    await page.keyboard.press('Enter');
    await page.keyboard.type('480');
    await page.keyboard.press('Enter');
    const popover = page.getByRole('dialog');
    await expect(popover).toContainText(`Spread 480 across ${FAKE_LEAF_COUNT} leaf cells`);
    await popover.getByRole('button', { name: 'Apply' }).click();
    await expect(popover).toBeHidden();
    const patches = () => backend.requests.filter((request) => request.method === 'PATCH');
    await expect.poll(() => patches().length).toBe(2);
    // The edit names the row by its path, outermost attribute first.
    expect(patches()[1]?.body).toMatchObject({
      worksheetId: '31',
      edits: [
        {
          path: [
            { attributeId: 'a-category', valueId: 'c1' },
            { attributeId: 'a-region', valueId: 'north' },
          ],
          measureId: 'r-units',
          periodId: 'q-2024-1',
          value: 480,
        },
      ],
    });
  });

  test('filters by a value of any attribute, and searches the row values', async ({ page }) => {
    await open(page, TWO);
    await page.getByRole('button', { name: 'Filter' }).click();
    const filter = page.getByRole('dialog');
    await filter.getByRole('tab', { name: 'Location' }).click();
    await filter.getByRole('combobox', { name: 'Region filter' }).click();
    await page.getByRole('option', { name: /South/ }).click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.getByText('Filtered view')).toBeVisible();

    await page.keyboard.press('Control+f');
    const search = page.getByPlaceholder('Search row values by name or code');
    await expect(search).toBeFocused();
    await search.fill('north');
    // The filter keeps South only, so North has no match.
    await expect(page.getByRole('status')).toHaveText(/No matches/);
    await search.fill('south');
    await expect(page.getByRole('status')).toHaveText(/\d+ match/);
  });
});
