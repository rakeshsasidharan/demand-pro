import { expect, test } from './support/acceptance';
import { seededFixture } from './support/fixture';
import { cell, grid, openProductByYear, pathOf, reveal, valueOf } from './support/worksheet';

/**
 * Finding rows in a large sheet: the filter on attribute values and its banner, and search over
 * the row values with path reveal (tech spec §9.4, §9.5).
 */

test.describe('finding rows', () => {
  test('a filter shows only matching rows under a banner, and totals still include all', async ({
    page,
  }, testInfo) => {
    const [first, second] = seededFixture(testInfo).level('PRODUCT', 0);
    if (first === undefined || second === undefined) {
      throw new Error('The fixture needs two categories');
    }
    await openProductByYear(page);
    const kept = cell(page, 'Unconstrained', [second.name], '2025');
    const before = await valueOf(kept);

    // The Product tab is open first; its Category picker keeps the second category only.
    await page.getByRole('button', { name: /^Filter/ }).click();
    const panel = page.getByRole('dialog');
    await panel.getByRole('tab', { name: 'Product' }).click();
    await panel.getByRole('combobox', { name: 'Category filter' }).click();
    await page.getByRole('option', { name: new RegExp(`^${second.name} `) }).click();
    // The first Escape closes the value picker, the second the filter.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    const banner = page.getByRole('alert').filter({ hasText: 'Filtered view' });
    await expect(banner).toContainText('Filtered view — totals include all members');
    await expect(page.getByRole('button', { name: /^Filter/ })).toContainText('1');
    await expect(
      grid(page).getByRole('rowheader', { name: new RegExp(`^${first.name}, `) }),
    ).toHaveCount(0);
    await expect(
      grid(page).getByRole('rowheader', { name: new RegExp(`^${second.name}, `) }),
    ).toBeVisible();
    // The kept member's values are not recalculated for the filter.
    expect(await valueOf(kept)).toBe(before);

    await banner.getByRole('button', { name: 'Clear filters' }).click();
    await expect(banner).toHaveCount(0);
    await expect(
      grid(page).getByRole('rowheader', { name: new RegExp(`^${first.name}, `) }),
    ).toBeVisible();
  });

  test('search finds a leaf by name and reveals it, expanding its ancestors', async ({
    page,
  }, testInfo) => {
    const fixture = seededFixture(testInfo);
    // A product a few levels down, under collapsed groups.
    const [, , , , , , product] = fixture.level('PRODUCT', 3);
    if (product === undefined) throw new Error('The fixture needs seven products');
    const ancestors = fixture.ancestors('PRODUCT', product.code);
    await openProductByYear(page);
    const productRow = grid(page).getByRole('rowheader', {
      name: new RegExp(`^${product.name}, Product Product`),
    });
    await expect(productRow).toHaveCount(0);

    await page.getByRole('button', { name: 'Search' }).click();
    const search = page.getByPlaceholder('Search row values by name or code');
    await expect(search).toBeFocused();
    await search.fill(product.name);
    const suggestion = page.getByRole('option', {
      name: `${product.name} ${ancestors.map((member) => member.name).join(' › ')}`,
      exact: true,
    });
    await expect(suggestion).toBeVisible();
    await suggestion.click();

    // The search closes, the row is shown with its path expanded, and it has the keyboard.
    await expect(search).toHaveCount(0);
    await expect(productRow).toBeVisible();
    await expect(productRow).toBeFocused();
    await expect(
      cell(page, 'Unconstrained', pathOf(fixture, 'PRODUCT', product), '2025'),
    ).toBeVisible();
    for (const ancestor of ancestors) {
      await expect(
        await reveal(
          grid(page).getByRole('rowheader', { name: new RegExp(`^${ancestor.name}, `) }),
        ),
      ).toHaveAccessibleName(/expanded$/);
    }
  });
});
