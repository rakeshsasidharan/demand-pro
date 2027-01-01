import type { Page } from '@playwright/test';
import { ModelLookup } from './support/api';
import { expect, test } from './support/acceptance';
import { seededFixture, type FixtureMember, type SeededFixture } from './support/fixture';
import {
  cell,
  expectReconciled,
  expectValue,
  grid,
  openWorksheet,
  pathOf,
  reveal,
  SEEDED_WORKSHEET,
  setDepth,
  sumOf,
  valueOf,
} from './support/worksheet';

/**
 * Rows grouped by attributes of two dimensions (tech spec D28) on the seeded model: Product's
 * Category, Family, Type and Product, then Location's Region. A row is a path of attribute values,
 * so a product's row under its Type breaks down by the regions its sites are in. The tests cover
 * the grid expanded, partly collapsed and fully collapsed, and an aggregate edit on a row that
 * spans both dimensions: the spread stays inside the row's group, every roll-up moves with it,
 * and the history of the row above shows its share (D30).
 */

/** A product that is sold in two regions and has a sibling under the same type. */
interface Subject {
  readonly product: FixtureMember;
  readonly sibling: FixtureMember;
  /** The names of the regions of the product's sites, in display order. */
  readonly regions: readonly string[];
  /** The same for the sibling. */
  readonly siblingRegions: readonly string[];
}

/** The first product of a category that sells in both regions and has a selling sibling. */
function findSubject(fixture: SeededFixture, category: FixtureMember): Subject {
  const { dimensions, rows } = fixture.intersectionRows('DEMAND');
  const productColumn = dimensions.indexOf('PRODUCT');
  const locationColumn = dimensions.indexOf('LOCATION');
  const regionsOf = new Map<string, Set<string>>();
  for (const row of rows) {
    const site = row[locationColumn] ?? '';
    const [region] = fixture.ancestors('LOCATION', site);
    if (region === undefined) continue;
    const product = row[productColumn] ?? '';
    regionsOf.set(product, (regionsOf.get(product) ?? new Set()).add(region.code));
  }
  const products = fixture.level('PRODUCT', 3);
  for (const product of products) {
    const regions = regionsOf.get(product.code);
    if (regions === undefined || regions.size < 2) continue;
    if (fixture.ancestors('PRODUCT', product.code)[0]?.code !== category.code) continue;
    const sibling = fixture
      .children('PRODUCT', product.parentCode ?? '')
      .find((other) => other.code !== product.code && regionsOf.has(other.code));
    if (sibling === undefined) continue;
    const namesOf = (codes: ReadonlySet<string>): string[] =>
      fixture
        .level('LOCATION', 0)
        .filter((region) => codes.has(region.code))
        .map((region) => region.name);
    return {
      product,
      sibling,
      regions: namesOf(regions),
      siblingRegions: namesOf(regionsOf.get(sibling.code) ?? new Set()),
    };
  }
  throw new Error(`The fixture has no product of ${category.name} sold in two regions`);
}

const MEASURE = 'Unconstrained';
const EDITED = 'Consensus';

const unconstrained = (page: Page, path: readonly string[], period: string) =>
  cell(page, MEASURE, path, period);

const groupRow = (page: Page, name: string, attribute: string) =>
  grid(page).getByRole('rowheader', { name: new RegExp(`^${name}, ${attribute}, `) });

test.describe('rows grouped by attributes of two dimensions', () => {
  test('expanded, partly collapsed and fully collapsed rows add up to the same totals', async ({
    page,
  }, testInfo) => {
    const fixture = seededFixture(testInfo);
    const [category] = fixture.level('PRODUCT', 0);
    if (category === undefined) throw new Error('The fixture has no categories');
    const { product, sibling, regions, siblingRegions } = findSubject(fixture, category);
    const productPath = pathOf(fixture, 'PRODUCT', product);
    const siblingPath = pathOf(fixture, 'PRODUCT', sibling);
    await openWorksheet(page, SEEDED_WORKSHEET);
    await setDepth(page, 'Time', 'Year');

    // Down to the product, each row is one product over all of its sites.
    await setDepth(page, 'Row', 'Product');
    const productTotal =
      (await valueOf(await reveal(unconstrained(page, productPath, '2025')))) ?? 0;
    const siblingTotal =
      (await valueOf(await reveal(unconstrained(page, siblingPath, '2025')))) ?? 0;

    // Expanded: the product row gives way to one row per region, and they add up to it.
    await setDepth(page, 'Row', 'Region');
    await expect(
      await reveal(groupRow(page, product.name, 'Product Product')),
    ).toHaveAccessibleName(/expanded$/);
    for (const region of regions) {
      await expect(await reveal(groupRow(page, region, 'Location Region'))).toBeVisible();
    }
    await expect(unconstrained(page, productPath, '2025')).toHaveCount(0);
    expectReconciled(
      await sumOf(regions.map((region) => unconstrained(page, [...productPath, region], '2025'))),
      productTotal,
      regions.length,
    );

    // Partly collapsed: one product folds back to its total while its sibling keeps its regions.
    await (
      await reveal(page.getByRole('button', { name: `Collapse ${product.name}`, exact: true }))
    ).click();
    await expect(groupRow(page, product.name, 'Product Product')).toHaveAccessibleName(
      /collapsed$/,
    );
    expectReconciled(
      (await valueOf(await reveal(unconstrained(page, productPath, '2025')))) ?? 0,
      productTotal,
      1,
    );
    await expect(unconstrained(page, [...productPath, regions[0] ?? ''], '2025')).toHaveCount(0);
    await expect(groupRow(page, sibling.name, 'Product Product')).toHaveAccessibleName(/expanded$/);
    expectReconciled(
      await sumOf(
        siblingRegions.map((region) => unconstrained(page, [...siblingPath, region], '2025')),
      ),
      siblingTotal,
      siblingRegions.length,
    );

    // Fully collapsed: one row for everything adds up every category.
    await setDepth(page, 'Row', 'Category');
    const categories = fixture.level('PRODUCT', 0);
    const sum = await sumOf(categories.map((top) => unconstrained(page, [top.name], '2025')));
    await setDepth(page, 'Row', 'All');
    const all = (await valueOf(unconstrained(page, ['All'], '2025'))) ?? 0;
    expectReconciled(sum, all, categories.length);
  });

  test('an aggregate edit on a product in a region spreads inside that group and refreshes the roll-ups', async ({
    page,
  }, testInfo) => {
    const fixture = seededFixture(testInfo);
    // Categories 0 to 2 belong to the other tests, which edit them too.
    const category = fixture.level('PRODUCT', 0)[3];
    if (category === undefined) throw new Error('The fixture needs four categories');
    const { product, regions } = findSubject(fixture, category);
    const [edited, other] = regions;
    if (edited === undefined || other === undefined) throw new Error('Two regions are needed');
    const type = fixture.ancestors('PRODUCT', product.code).at(-1);
    if (type === undefined) throw new Error('The product has no type');
    const productPath = pathOf(fixture, 'PRODUCT', product);
    const typePath = pathOf(fixture, 'PRODUCT', type);
    const consensus = (path: readonly string[]) => cell(page, EDITED, path, '2026');

    await openWorksheet(page, SEEDED_WORKSHEET);
    await setDepth(page, 'Time', 'Year');
    await setDepth(page, 'Row', 'Type');
    const typeBefore = (await valueOf(await reveal(consensus(typePath)))) ?? 0;

    await setDepth(page, 'Row', 'Region');
    const editedPath = [...productPath, edited];
    const otherPath = [...productPath, other];
    const editedBefore = (await valueOf(await reveal(consensus(editedPath)))) ?? 0;
    const otherBefore = (await valueOf(await reveal(consensus(otherPath)))) ?? 0;
    const target = Math.round(editedBefore) + 12_000;

    const editedCell = await reveal(consensus(editedPath));
    await editedCell.click();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('textbox', { name: /^Edit / })).toBeFocused();
    await page.keyboard.type(String(target));
    await page.keyboard.press('Enter');
    // The confirmation names the leaf cells of this product in this region only.
    const confirmation = page.getByRole('dialog').filter({ hasText: 'Spread' });
    await expect(confirmation).toContainText(
      /Spread [\d,]+ across [\d,]+ leaf cells in proportion to current values/,
    );
    await confirmation.getByRole('button', { name: 'Apply' }).click();
    await expect(confirmation).toBeHidden();
    await expectValue(consensus(editedPath), target);
    // The product's other region is not part of the edit.
    expect(await valueOf(await reveal(consensus(otherPath)))).toBe(otherBefore);

    // Every row above moves by the same amount.
    await setDepth(page, 'Row', 'Type');
    expectReconciled(
      (await valueOf(await reveal(consensus(typePath)))) ?? 0,
      typeBefore + (target - editedBefore),
      2,
    );

    // The server kept it: a fresh load shows it.
    await page.reload();
    await expect(grid(page).getByRole('gridcell').first()).toBeVisible();
    await setDepth(page, 'Time', 'Year');
    await setDepth(page, 'Row', 'Region');
    await expectValue(await reveal(consensus(editedPath)), target);

    // The history of the type row above shows the edit and what it did to this row (D30).
    const lookup = await ModelLookup.load(page.request);
    const typeRow = await lookup.path('PRODUCT', [
      ['Category', category.name],
      ['Family', fixture.ancestors('PRODUCT', product.code)[1]?.name ?? ''],
      ['Type', type.name],
    ]);
    const search = new URLSearchParams({
      scenarioId: lookup.scenarioId,
      measureId: lookup.measureId(EDITED),
      periodId: lookup.periodId('2026'),
      path: JSON.stringify(typeRow),
    });
    await expect
      .poll(
        async () => {
          const response = await page.request.get(`/api/cells/history?${search.toString()}`);
          const body = (await response.json()) as { entries?: unknown[] };
          return body.entries?.length ?? 0;
        },
        { message: 'the edit reaches the history of the row above it' },
      )
      .toBeGreaterThan(0);
    const response = await page.request.get(`/api/cells/history?${search.toString()}`);
    const trail = (await response.json()) as {
      entries: Array<{
        sameCell: boolean;
        newAggregate: number | null;
        leafCount: number;
        share?: { change?: number | null; changedCells: number };
      }>;
    };
    const [entry] = trail.entries;
    expect(entry?.sameCell).toBe(false);
    expect(entry?.share?.changedCells).toBeGreaterThan(0);
    expect(Math.abs((entry?.share?.change ?? 0) - (target - editedBefore))).toBeLessThanOrEqual(2);
  });
});
