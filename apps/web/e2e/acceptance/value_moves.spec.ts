import { expect, test } from './support/acceptance';
import { seededFixture } from './support/fixture';
import {
  cell,
  expectReconciled,
  grid,
  openWorksheet,
  pathOf,
  reveal,
  SEEDED_WORKSHEET,
  setDepth,
  valueOf,
} from './support/worksheet';

/**
 * A value change of a main item moves its totals (tech spec D29). A main items file gives a
 * product another value of its Type attribute: the totals of the two types move by what the
 * product holds, and nothing above them (its Family and Category values are the same) changes.
 * This file sorts last, so that the product's new place touches no other test.
 */

const MEASURE = 'Unconstrained';
const PERIOD = '2025';

/** The code the conversion gives a value: upper case, each run of other characters a `-`. */
function valueCode(name: string): string {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

test('a main items file that moves a product to another Type moves the totals of both types', async ({
  page,
}, testInfo) => {
  const fixture = seededFixture(testInfo);
  const category = fixture.level('PRODUCT', 0)[3];
  const family = category === undefined ? undefined : fixture.children('PRODUCT', category.code)[0];
  if (category === undefined || family === undefined) {
    throw new Error('The fixture needs four categories with families');
  }
  const [from, to] = fixture.children('PRODUCT', family.code);
  if (from === undefined || to === undefined) throw new Error('The family needs two types');
  const sold = new Set(fixture.intersectionRows('DEMAND').rows.map((row) => row[0]));
  const product = fixture.children('PRODUCT', from.code).find((item) => sold.has(item.code));
  if (product === undefined) throw new Error('The first type has no product that holds values');
  const unconstrained = (path: readonly string[]) => cell(page, MEASURE, path, PERIOD);
  const fromPath = pathOf(fixture, 'PRODUCT', from);
  const toPath = pathOf(fixture, 'PRODUCT', to);
  const familyPath = pathOf(fixture, 'PRODUCT', family);

  await openWorksheet(page, SEEDED_WORKSHEET);
  await setDepth(page, 'Time', 'Year');
  await setDepth(page, 'Row', 'Product');
  const held =
    (await valueOf(await reveal(unconstrained(pathOf(fixture, 'PRODUCT', product))))) ?? 0;
  expect(held).toBeGreaterThan(0);
  await setDepth(page, 'Row', 'Type');
  const fromBefore = (await valueOf(await reveal(unconstrained(fromPath)))) ?? 0;
  const toBefore = (await valueOf(await reveal(unconstrained(toPath)))) ?? 0;
  await setDepth(page, 'Row', 'Family');
  const familyBefore = (await valueOf(await reveal(unconstrained(familyPath)))) ?? 0;

  // The admin imports a main items file with the product's new Type value.
  await page.goto('/admin/dimensions');
  await page.getByRole('link', { name: 'Product', exact: true }).click();
  await page.getByRole('tab', { name: 'Import' }).click();
  await page.getByLabel('Main items CSV file').setInputFiles({
    name: 'move.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`code,name,TYPE\n${product.code},${product.name},${valueCode(to.name)}\n`),
  });
  await page.getByRole('button', { name: 'Upload and import' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Import completed' })).toBeVisible();

  // A planner opening the worksheet finds the totals where the product now is.
  await openWorksheet(page, SEEDED_WORKSHEET);
  await setDepth(page, 'Time', 'Year');
  await setDepth(page, 'Row', 'Type');
  expectReconciled(
    (await valueOf(await reveal(unconstrained(fromPath)))) ?? 0,
    fromBefore - held,
    1,
  );
  expectReconciled((await valueOf(await reveal(unconstrained(toPath)))) ?? 0, toBefore + held, 1);
  await setDepth(page, 'Row', 'Family');
  expectReconciled((await valueOf(await reveal(unconstrained(familyPath)))) ?? 0, familyBefore, 2);

  // Down to the product, its row is under the new Type and no longer under the old one.
  await setDepth(page, 'Row', 'Product');
  expectReconciled(
    (await valueOf(await reveal(unconstrained([...toPath, product.name])))) ?? 0,
    held,
    1,
  );
  await expect(
    grid(page).getByRole('gridcell', {
      name: new RegExp(`^${MEASURE} for ${[...fromPath, product.name].join(', ')}, `),
    }),
  ).toHaveCount(0);
});
