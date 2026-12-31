import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/acceptance';
import { seededFixture } from './support/fixture';
import {
  cell,
  expectValue,
  grid,
  openWorksheet,
  reveal,
  setDepth,
  valueOf,
} from './support/worksheet';

/**
 * An administrator builds a model from nothing through the admin pages: a dimension with its
 * members, a cube over it with intersections, a measure and a worksheet with a slicer. A
 * planner then plans in that worksheet. Every step goes through the real API.
 */

const WORKSHEET = 'Channel planning';
const MEASURE = 'Channel plan';
const CSV_HEADER = 'dimension_code,code,name,parent_code,depth,sort_order,attributes';

function csv(name: string, lines: readonly string[]) {
  return { name, mimeType: 'text/csv', buffer: Buffer.from(`${lines.join('\n')}\n`) };
}

/** Chooses the option of a native select whose text starts with `prefix`. */
async function selectStartingWith(select: Locator, prefix: string): Promise<void> {
  const option = select.locator('option').filter({ hasText: new RegExp(`^${prefix}`) });
  const value = await option.first().getAttribute('value');
  if (value === null) throw new Error(`No option starting with ${prefix}`);
  await select.selectOption(value);
}

async function createChannelDimension(page: Page): Promise<void> {
  await page.goto('/admin/dimensions');
  await page.getByRole('button', { name: 'New dimension' }).click();
  const dialog = page.getByRole('dialog', { name: 'New dimension' });
  await dialog.getByRole('textbox', { name: 'Code' }).fill('CHANNEL');
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Channel');
  await dialog.getByRole('textbox', { name: 'Level 1' }).fill('Group');
  await dialog.getByRole('button', { name: 'Add level' }).click();
  await dialog.getByRole('textbox', { name: 'Level 2' }).fill('Channel');
  await dialog.getByRole('button', { name: 'Create dimension' }).click();
  await expect(page.getByRole('heading', { name: 'Channel', level: 1 })).toBeVisible();
  await expect(page.getByText('2 levels · 0 members')).toBeVisible();

  // The group through the member editor…
  await page.getByRole('tab', { name: 'Members' }).click();
  await page.getByRole('button', { name: 'Add member' }).first().click();
  const member = page.getByRole('dialog', { name: 'New Group' });
  await member.getByRole('textbox', { name: 'Member code' }).fill('DIRECT');
  await member.getByRole('textbox', { name: 'Member name' }).fill('Direct');
  await member.getByRole('button', { name: 'Create member' }).click();
  await expect(member).toBeHidden();
  await expect(page.getByText('2 levels · 1 member')).toBeVisible();

  // …and its channels from a CSV file.
  await page.getByRole('tab', { name: 'Import' }).click();
  await page
    .getByLabel('Members CSV file')
    .setInputFiles(
      csv('channels.csv', [
        CSV_HEADER,
        'CHANNEL,WEB,Web store,DIRECT,1,1,',
        'CHANNEL,STORES,Retail stores,DIRECT,1,2,',
      ]),
    );
  await page.getByRole('button', { name: 'Upload and import' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Import completed' })).toBeVisible();
  await expect(page.getByText(/Members created: 2/)).toBeVisible();
  await expect(page.getByText('2 levels · 3 members')).toBeVisible();
}

async function createCube(page: Page, products: readonly string[]): Promise<void> {
  await page.goto('/admin/cubes');
  await page.getByRole('button', { name: 'New cube' }).click();
  const dialog = page.getByRole('dialog', { name: 'New cube' });
  await dialog.getByRole('textbox', { name: 'Cube code' }).fill('CHANNEL_DEMAND');
  await dialog.getByRole('textbox', { name: 'Cube name' }).fill('Channel demand');
  await dialog.getByRole('checkbox', { name: 'Product' }).check();
  await dialog.getByRole('checkbox', { name: 'Channel' }).check();
  await dialog.getByRole('button', { name: 'Create cube' }).click();
  await expect(page.getByRole('heading', { name: 'Channel demand', level: 1 })).toBeVisible();
  await expect(page.getByText('Product × Channel × Time')).toBeVisible();

  const rows = products.flatMap((product) => [`${product},WEB`, `${product},STORES`]);
  await page
    .getByLabel('Intersections CSV file')
    .setInputFiles(csv('intersections.csv', ['PRODUCT,CHANNEL', ...rows]));
  await page.getByRole('button', { name: 'Upload and import' }).first().click();
  await expect(page.getByText(`${String(rows.length)} intersections`)).toBeVisible();
}

async function createMeasure(page: Page): Promise<void> {
  await page.goto('/admin/measures/new');
  const form = page.getByRole('form', { name: 'Measure definition' });
  await form.getByRole('combobox', { name: 'Cube' }).selectOption({ label: 'Channel demand' });
  await form.getByRole('textbox', { name: 'Measure code' }).fill('CHANNEL_PLAN');
  await form.getByRole('textbox', { name: 'Measure name' }).fill(MEASURE);
  await expect(form.getByRole('combobox', { name: 'Default rule' })).toHaveValue('sum');
  await expect(form.getByRole('switch', { name: 'Planners can edit this measure' })).toBeChecked();
  await page.getByRole('button', { name: 'Save measure' }).click();
  await expect(page).toHaveURL(/\/admin\/measures(\/\d+)?$/);
  await page.goto('/admin/measures');
  await expect(page.getByRole('link', { name: MEASURE, exact: true })).toBeVisible();
}

async function createWorksheet(page: Page): Promise<void> {
  await page.goto('/admin/worksheets/new');
  const form = page.getByRole('form', { name: 'Worksheet definition' });
  await form.getByRole('textbox', { name: 'Worksheet name' }).fill(WORKSHEET);
  await form
    .getByRole('group', { name: /^Row dimensions/ })
    .getByRole('checkbox', { name: 'Product' })
    .check();
  await form
    .getByRole('group', { name: /^Slicers/ })
    .getByRole('checkbox', { name: 'Channel' })
    .check();
  await form.getByRole('checkbox', { name: MEASURE }).check();
  await form.getByRole('combobox', { name: 'Pick periods by' }).selectOption({ label: 'Month' });
  await selectStartingWith(form.getByRole('combobox', { name: 'First period' }), 'Jan 2026');
  await selectStartingWith(form.getByRole('combobox', { name: 'Last period' }), 'Jun 2026');
  await page.getByRole('button', { name: 'Save worksheet' }).click();
  await expect(page).toHaveURL(/\/admin\/worksheets(\/\d+)?$/);
  await page.goto('/admin/worksheets');
  await expect(page.getByRole('link', { name: WORKSHEET, exact: true })).toBeVisible();
}

test('an admin builds a dimension, cube, measure and worksheet, and a planner plans in it', async ({
  page,
}, testInfo) => {
  // The seed is in the attribute format (#232), and these steps drive the tree-format admin
  // pages and a slicer, which D28 removes. This flow moves to the attribute admin pages of #233
  // in #262.
  test.fixme(true, 'Moves to the attribute admin pages in #262');
  test.slow();
  const products = seededFixture(testInfo).level('PRODUCT', 3).slice(0, 2);
  const [product] = products;
  if (product === undefined) throw new Error('The fixture has no products');

  await createChannelDimension(page);
  await createCube(
    page,
    products.map((p) => p.code),
  );
  await createMeasure(page);
  await createWorksheet(page);

  // A planner opens it: rows are products, the channel is a slicer, the horizon is H1 2026.
  await openWorksheet(page, WORKSHEET);
  const slicer = page.getByRole('combobox', { name: 'Channel', exact: true });
  await expect(slicer).toHaveText(/^All/);
  await setDepth(page, 'Row', 'Product');
  await setDepth(page, 'Time', 'Month');
  const plan = (member: string, period: string) => cell(page, MEASURE, [member], period);
  const january = await reveal(plan(product.name, 'Jan 2026'));
  expect(await valueOf(january)).toBeNull();

  // Plan for one channel: the new measure has no values yet, so the month spreads equally.
  await slicer.click();
  await page.getByRole('option', { name: /^Web store/ }).click();
  await expect(slicer).toHaveText(/Web store/);
  const webJanuary = await reveal(plan(product.name, 'Jan 2026'));
  await webJanuary.click();
  await page.keyboard.press('Enter');
  await page.keyboard.type('400');
  await page.keyboard.press('Enter');
  const confirmation = page.getByRole('dialog').filter({ hasText: 'Spread' });
  await expect(confirmation).toContainText(/Spread 400 across [\d,]+ leaf cells/);
  await confirmation.getByRole('button', { name: 'Apply' }).click();
  await expectValue(plan(product.name, 'Jan 2026'), 400);

  // A slicer change shows the other channel's numbers, and All adds them up.
  await slicer.click();
  await page.getByRole('option', { name: /^Retail stores/ }).click();
  await expect(slicer).toHaveText(/Retail stores/);
  expect(await valueOf(await reveal(plan(product.name, 'Jan 2026')))).toBeNull();
  await slicer.click();
  await page.getByRole('option', { name: /^All/ }).click();
  await expectValue(await reveal(plan(product.name, 'Jan 2026')), 400);

  // The plan is stored: a fresh load of the web channel shows it.
  await page.reload();
  await expect(grid(page)).toBeVisible();
  await slicer.click();
  await page.getByRole('option', { name: /^Web store/ }).click();
  await setDepth(page, 'Row', 'Product');
  await setDepth(page, 'Time', 'Month');
  await expectValue(await reveal(plan(product.name, 'Jan 2026')), 400);
});
