import { expect, test } from './support/acceptance';
import { seededFixture } from './support/fixture';
import {
  cell,
  expectReconciled,
  grid,
  openProductByYear,
  pathOf,
  periodHeaders,
  reveal,
  sumOf,
  valueOf,
} from './support/worksheet';

/**
 * The product spec's acceptance scenarios (PS §13.3) on the seeded datagen model: Product is
 * Category › Family › Type › Product, time is Year › Quarter › Month › Week, and every measure
 * of the Demand cube adds up by sum. The seed converts the levels to attributes, so a product
 * row is grouped by Category, then Family, then Type, over all locations, and its path is its
 * ancestors' names, then its own. The scenarios read Unconstrained, which no test edits.
 */

const MEASURE = 'Unconstrained';
const MEASURES = ['Unconstrained', 'P50', 'Consensus', 'Actual Orders'];

const unconstrained = (page: Parameters<typeof cell>[0], path: readonly string[], period: string) =>
  cell(page, MEASURE, path, period);

const memberRow = (page: Parameters<typeof cell>[0], name: string, level: string) =>
  grid(page).getByRole('rowheader', { name: new RegExp(`^${name}, Product ${level}, `) });

test.describe('PS §13.3 acceptance scenarios', () => {
  test('A: a product parent rolls up its children, and expanding it shows them instead', async ({
    page,
  }, testInfo) => {
    const fixture = seededFixture(testInfo);
    const [category] = fixture.level('PRODUCT', 0);
    if (category === undefined) throw new Error('The fixture has no categories');
    const families = fixture.children('PRODUCT', category.code);
    await openProductByYear(page);

    // 1–3. At the top level the category shows one group of measure rows, over all its products.
    await expect(memberRow(page, category.name, 'Category')).toHaveAccessibleName(/collapsed$/);
    for (const measure of MEASURES) {
      await expect(cell(page, measure, pathOf(fixture, 'PRODUCT', category), '2025')).toHaveCount(
        1,
      );
    }
    const total = await valueOf(unconstrained(page, pathOf(fixture, 'PRODUCT', category), '2025'));

    // 4–5. Expanding it replaces its measure rows with one group per child.
    await page.getByRole('button', { name: `Expand ${category.name}`, exact: true }).click();
    await expect(memberRow(page, category.name, 'Category')).toHaveAccessibleName(/expanded$/);
    await expect(unconstrained(page, pathOf(fixture, 'PRODUCT', category), '2025')).toHaveCount(0);
    for (const family of families) {
      await expect(await reveal(memberRow(page, family.name, 'Family'))).toBeVisible();
    }

    // 6. The children reconcile to the parent by the measure's rule (sum).
    const children = await sumOf(
      families.map((family) => unconstrained(page, pathOf(fixture, 'PRODUCT', family), '2025')),
    );
    expectReconciled(children, total ?? 0, families.length);
  });

  test('B: expanded and collapsed product members sit side by side', async ({ page }, testInfo) => {
    const fixture = seededFixture(testInfo);
    const [category, otherCategory] = fixture.level('PRODUCT', 0);
    if (category === undefined || otherCategory === undefined) {
      throw new Error('The fixture needs two categories');
    }
    const [family, sibling] = fixture.children('PRODUCT', category.code);
    if (family === undefined || sibling === undefined) {
      throw new Error('The first category needs two families');
    }
    const types = fixture.children('PRODUCT', family.code);
    await openProductByYear(page);
    await page.getByRole('button', { name: `Expand ${category.name}`, exact: true }).click();
    const familyTotal = await valueOf(
      await reveal(unconstrained(page, pathOf(fixture, 'PRODUCT', family), '2025')),
    );

    // 1. Expand one family to its types; 2. leave its sibling collapsed.
    await page.getByRole('button', { name: `Expand ${family.name}`, exact: true }).click();

    // 3. The expanded family's children show individually and still add up to it.
    for (const type of types) {
      await expect(await reveal(memberRow(page, type.name, 'Type'))).toBeVisible();
    }
    expectReconciled(
      await sumOf(
        types.map((type) => unconstrained(page, pathOf(fixture, 'PRODUCT', type), '2025')),
      ),
      familyTotal ?? 0,
      types.length,
    );

    // 4. The collapsed sibling keeps its aggregated measure rows.
    await expect(await reveal(memberRow(page, sibling.name, 'Family'))).toHaveAccessibleName(
      /collapsed$/,
    );
    await expect(
      await reveal(unconstrained(page, pathOf(fixture, 'PRODUCT', sibling), '2025')),
    ).toBeVisible();

    // 5. An unrelated branch keeps its own state: the next category is still collapsed.
    await expect(
      await reveal(memberRow(page, otherCategory.name, 'Category')),
    ).toHaveAccessibleName(/collapsed$/);
    await expect(
      await reveal(unconstrained(page, pathOf(fixture, 'PRODUCT', otherCategory), '2025')),
    ).toBeVisible();
  });

  test('C: one period expands down to weeks while the others keep their level', async ({
    page,
  }, testInfo) => {
    const fixture = seededFixture(testInfo);
    const [category] = fixture.level('PRODUCT', 0);
    if (category === undefined) throw new Error('The fixture has no categories');
    await openProductByYear(page);
    const member = pathOf(fixture, 'PRODUCT', category);
    const quarters = ['Q1 2025', 'Q2 2025', 'Q3 2025', 'Q4 2025'];
    const months = ['Jan 2025', 'Feb 2025', 'Mar 2025'];

    // 1–2. Year columns; expanding 2025 shows its quarters, and 2026 stays a year.
    const year = await valueOf(unconstrained(page, member, '2025'));
    await page.getByRole('button', { name: 'Expand 2025', exact: true }).click();
    expect(await periodHeaders(page)).toEqual(['2025', '2026', ...quarters]);
    await expect(grid(page).getByRole('columnheader', { name: '2026, collapsed' })).toBeVisible();
    expectReconciled(
      await sumOf(quarters.map((quarter) => unconstrained(page, member, quarter))),
      year ?? 0,
      quarters.length,
    );

    // 3. One quarter to months; the other quarters stay quarters.
    const quarter = await valueOf(unconstrained(page, member, 'Q1 2025'));
    await page.getByRole('button', { name: 'Expand Q1 2025', exact: true }).click();
    expect(await periodHeaders(page)).toEqual(['2025', '2026', ...quarters, ...months]);
    for (const other of quarters.slice(1)) {
      await expect(
        grid(page).getByRole('columnheader', { name: `${other}, collapsed` }),
      ).toBeVisible();
    }
    expectReconciled(
      await sumOf(months.map((month) => unconstrained(page, member, month))),
      quarter ?? 0,
      months.length,
    );

    // 4. One month to weeks; the other months stay months.
    const month = await valueOf(unconstrained(page, member, 'Jan 2025'));
    await page.getByRole('button', { name: 'Expand Jan 2025', exact: true }).click();
    // A closed week's header also says so, and the closed flag can land before or after the
    // headers are drawn, so the name may or may not carry the suffix here.
    await expect(
      grid(page).getByRole('columnheader', { name: /^\d{4}-W\d{2}(?:, closed period)?$/ }),
    ).not.toHaveCount(0);
    const weeks = (await periodHeaders(page)).filter((name) => /^\d{4}-W\d{2}$/.test(name));
    // A week belongs to exactly one month (calendar membership is explicit), so January has
    // four or five of them.
    expect(weeks.length).toBeGreaterThanOrEqual(4);
    expect(weeks.length).toBeLessThanOrEqual(5);
    for (const other of ['Feb 2025', 'Mar 2025']) {
      await expect(
        grid(page).getByRole('columnheader', { name: `${other}, collapsed` }),
      ).toBeVisible();
    }

    // 5–6. The weeks reconcile to their month.
    expectReconciled(
      await sumOf(weeks.map((week) => unconstrained(page, member, week))),
      month ?? 0,
      weeks.length,
    );
  });

  test('D: product and time expansion are independent', async ({ page }, testInfo) => {
    const fixture = seededFixture(testInfo);
    const [category] = fixture.level('PRODUCT', 0);
    if (category === undefined) throw new Error('The fixture has no categories');
    const [family] = fixture.children('PRODUCT', category.code);
    if (family === undefined) throw new Error('The first category has no families');
    await openProductByYear(page);

    // 1–2. Expand one product branch and one time branch.
    await page.getByRole('button', { name: `Expand ${category.name}`, exact: true }).click();
    await page.getByRole('button', { name: 'Expand 2025', exact: true }).click();
    const projection = await periodHeaders(page);
    expect(projection).toContain('Q1 2025');
    await expect(memberRow(page, family.name, 'Family')).toBeVisible();

    // 3–4. Collapsing the product branch leaves the time projection as it was.
    await page.getByRole('button', { name: `Collapse ${category.name}`, exact: true }).click();
    await expect(memberRow(page, family.name, 'Family')).toHaveCount(0);
    expect(await periodHeaders(page)).toEqual(projection);
    await expect(
      unconstrained(page, pathOf(fixture, 'PRODUCT', category), 'Q1 2025'),
    ).toBeVisible();

    // 5–6. Expanding it again leaves the time projection as it was too.
    await page.getByRole('button', { name: `Expand ${category.name}`, exact: true }).click();
    await expect(memberRow(page, family.name, 'Family')).toBeVisible();
    expect(await periodHeaders(page)).toEqual(projection);
    await expect(unconstrained(page, pathOf(fixture, 'PRODUCT', family), 'Q1 2025')).toBeVisible();
  });
});
