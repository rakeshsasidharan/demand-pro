import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/acceptance';
import { seededFixture, type FixtureMember, type SeededFixture } from './support/fixture';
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
 * An administrator builds a model from nothing through the attribute admin pages: a Channel
 * dimension with a Group attribute and its values, then its main items from a main items file, a cube over Product,
 * Location and Channel with intersections, a measure and a worksheet whose rows group by
 * attributes of all three dimensions. A planner then plans in that worksheet: rows expanded,
 * partly collapsed and fully collapsed, an edit on one channel's row, and the roll-ups above it.
 * Every step goes through the real API.
 */

const WORKSHEET = 'Channel planning';
const MEASURE = 'Channel plan';
const CUBE = 'Channel demand';

/** The channels: code, name and the code of the group attribute value each one has. */
const CHANNELS = [
  { code: 'WEB', name: 'Web store', group: 'DIRECT' },
  { code: 'STORES', name: 'Retail stores', group: 'DIRECT' },
  { code: 'MARKET', name: 'Marketplace', group: 'PARTNER' },
] as const;

function csv(name: string, lines: readonly string[]) {
  return { name, mimeType: 'text/csv', buffer: Buffer.from(`${lines.join('\n')}\n`) };
}

/** The products and sites the cube holds: two of each, in different categories and regions. */
interface Scope {
  readonly products: readonly [FixtureMember, FixtureMember];
  readonly sites: readonly [FixtureMember, FixtureMember];
}

function scopeOf(fixture: SeededFixture): Scope {
  const categories = fixture.level('PRODUCT', 0);
  const regions = fixture.level('LOCATION', 0);
  const firstLeaf = (dimension: string, top: FixtureMember | undefined): FixtureMember => {
    let member = top;
    while (member !== undefined) {
      const [child] = fixture.children(dimension, member.code);
      if (child === undefined) return member;
      member = child;
    }
    throw new Error(`The fixture has no ${dimension} member`);
  };
  return {
    products: [firstLeaf('PRODUCT', categories[0]), firstLeaf('PRODUCT', categories[1])],
    sites: [firstLeaf('LOCATION', regions[0]), firstLeaf('LOCATION', regions[1])],
  };
}

async function createChannelDimension(page: Page): Promise<void> {
  await page.goto('/admin/dimensions');
  await page.getByRole('button', { name: 'New dimension' }).click();
  const dialog = page.getByRole('dialog', { name: 'New dimension' });
  await dialog.getByRole('textbox', { name: 'Code' }).fill('CHANNEL');
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Channel');
  await dialog.getByRole('textbox', { name: 'Main item name' }).fill('Channel');
  await dialog.getByRole('button', { name: 'Create dimension' }).click();
  await expect(page.getByRole('heading', { name: 'Channel', level: 1 })).toBeVisible();
  await expect(page.getByText('0 attributes · 0 main items')).toBeVisible();

  // The Group attribute and its values come first: a main items file adds no value (#264).
  const dimensionUrl = page.url();
  await page.getByRole('tab', { name: 'Attributes' }).click();
  const addAttribute = page.getByRole('form', { name: 'Add attribute' });
  await addAttribute.getByRole('textbox', { name: 'New attribute code' }).fill('GROUP');
  await addAttribute.getByRole('textbox', { name: 'Name' }).fill('GROUP');
  await addAttribute.getByRole('button', { name: 'Add attribute' }).click();
  await page.getByRole('button', { name: 'Actions for GROUP' }).click();
  await page.getByRole('menuitem', { name: 'Edit values' }).click();
  await page
    .getByLabel('GROUP values CSV file')
    .setInputFiles(
      csv('group_values.csv', [
        'code,description',
        ...[...new Set(CHANNELS.map((channel) => channel.group))].map(
          (group) => `${group},${group}`,
        ),
      ]),
    );
  await page.getByRole('button', { name: 'Upload and import' }).click();
  await expect(page.getByText('Import completed')).toBeVisible();

  // The channels and their group, from a main items file of values the list has.
  await page.goto(dimensionUrl);
  await page.getByRole('tab', { name: 'Import' }).click();
  await page
    .getByLabel('Main items CSV file')
    .setInputFiles(
      csv('channels.csv', [
        'code,name,GROUP',
        ...CHANNELS.map((channel) => `${channel.code},${channel.name},${channel.group}`),
      ]),
    );
  await page.getByRole('button', { name: 'Upload and import' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Import completed' })).toBeVisible();
  await expect(page.getByText('1 attribute · 3 main items')).toBeVisible();
}

/** Ticks one member in a picker of the Add intersections dialog, by its code. */
async function pick(dialog: Locator, dimension: string, code: string): Promise<void> {
  await dialog.getByRole('searchbox', { name: `Search ${dimension}` }).fill(code);
  await dialog.getByRole('checkbox', { name: new RegExp(`${code}$`) }).check();
}

async function createCube(page: Page, scope: Scope): Promise<void> {
  await page.goto('/admin/cubes');
  await page.getByRole('button', { name: 'New cube' }).click();
  const dialog = page.getByRole('dialog', { name: 'New cube' });
  await dialog.getByRole('textbox', { name: 'Cube code' }).fill('CHANNEL_DEMAND');
  await dialog.getByRole('textbox', { name: 'Cube name' }).fill(CUBE);
  await dialog.getByRole('checkbox', { name: 'Product' }).check();
  await dialog.getByRole('checkbox', { name: 'Location' }).check();
  await dialog.getByRole('checkbox', { name: 'Channel' }).check();
  await dialog.getByRole('button', { name: 'Create cube' }).click();
  await expect(page.getByRole('heading', { name: CUBE, level: 1 })).toBeVisible();
  await expect(page.getByText('Product × Location × Channel × Time')).toBeVisible();

  // Every product in every site and channel: the intersections the cube can hold values for.
  await page.getByRole('button', { name: 'Add intersections' }).first().click();
  const picker = page.getByRole('dialog', { name: 'Add intersections' });
  for (const product of scope.products) await pick(picker, 'Product', product.code);
  for (const site of scope.sites) await pick(picker, 'Location', site.code);
  for (const channel of CHANNELS) await pick(picker, 'Channel', channel.code);
  const combinations = scope.products.length * scope.sites.length * CHANNELS.length;
  await expect(picker.getByRole('status', { name: 'Combination count' })).toContainText(
    `${String(combinations)} combinations`,
  );
  await picker.getByRole('button', { name: 'Review and generate' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Create intersections' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Intersections added' })).toContainText(
    `Created ${String(combinations)} intersections`,
  );
}

async function createMeasure(page: Page): Promise<void> {
  await page.goto('/admin/measures/new');
  const form = page.getByRole('form', { name: 'Measure definition' });
  await form.getByRole('combobox', { name: 'Cube' }).selectOption({ label: CUBE });
  await form.getByRole('textbox', { name: 'Measure code' }).fill('CHANNEL_PLAN');
  await form.getByRole('textbox', { name: 'Measure name' }).fill(MEASURE);
  await expect(form.getByRole('combobox', { name: 'Default rule' })).toHaveValue('sum');
  await expect(form.getByRole('switch', { name: 'Planners can edit this measure' })).toBeChecked();
  await page.getByRole('button', { name: 'Save measure' }).click();
  await expect(page).toHaveURL(/\/admin\/measures(\/\d+)?$/);
  await page.goto('/admin/measures');
  await expect(page.getByRole('link', { name: MEASURE, exact: true })).toBeVisible();
}

/** Adds a row attribute from the Rows card: the attribute is found by its dimension and name. */
async function addRow(page: Page, dimension: string, attribute: string): Promise<void> {
  await page.getByRole('button', { name: 'Add row attribute' }).click();
  const list = page.getByRole('dialog').or(page.locator('[cmdk-root]'));
  await list.getByPlaceholder('Search attributes').fill(`${dimension} ${attribute}`);
  await list
    .getByRole('option', { name: new RegExp(`^${attribute}`) })
    .first()
    .click();
}

async function createWorksheet(page: Page): Promise<void> {
  await page.goto('/admin/worksheets/new');
  const form = page.getByRole('form', { name: 'Worksheet definition' });
  await form.getByRole('textbox', { name: 'Worksheet name' }).fill(WORKSHEET);
  await form.getByRole('checkbox', { name: MEASURE }).check();
  // Rows group by an attribute of each of the three dimensions, outermost first.
  await addRow(page, 'Product', 'Category');
  await addRow(page, 'Location', 'Region');
  await addRow(page, 'Channel', 'GROUP');
  await addRow(page, 'Channel', 'Channel');
  const rows = page.getByRole('list', { name: 'Row attributes, outermost first' });
  await expect(rows.getByRole('listitem')).toHaveCount(4);
  await form.getByRole('combobox', { name: 'Pick periods by' }).selectOption({ label: 'Month' });
  const first = form.getByRole('combobox', { name: 'First period' });
  const last = form.getByRole('combobox', { name: 'Last period' });
  await first.selectOption({ label: await optionLabel(first, 'Jan 2026') });
  await last.selectOption({ label: await optionLabel(last, 'Jun 2026') });
  await page.getByRole('button', { name: 'Save worksheet' }).click();
  await expect(page).toHaveURL(/\/admin\/worksheets(\/\d+)?$/);
  await page.goto('/admin/worksheets');
  await expect(page.getByRole('link', { name: WORKSHEET, exact: true })).toBeVisible();
}

/** The full text of the option of a native select that starts with `prefix`. */
async function optionLabel(select: Locator, prefix: string): Promise<string> {
  const labels = await select.locator('option').allTextContents();
  const found = labels.find((label) => label.startsWith(prefix));
  if (found === undefined) throw new Error(`No option starting with ${prefix}`);
  return found;
}

/** The attribute of the group of a channel, as its value shows in a row (its code). */
const GROUP_OF = Object.fromEntries(CHANNELS.map((channel) => [channel.name, channel.group]));

test.describe.configure({ mode: 'serial' });

test('an admin builds a dimension, cube, measure and worksheet on attribute dimensions', async ({
  page,
}, testInfo) => {
  test.slow();
  const scope = scopeOf(seededFixture(testInfo));
  await createChannelDimension(page);
  await createCube(page, scope);
  await createMeasure(page);
  await createWorksheet(page);
});

test('a planner groups rows by Product, Location and Channel and plans one channel', async ({
  page,
}, testInfo) => {
  test.slow();
  const fixture = seededFixture(testInfo);
  const scope = scopeOf(fixture);
  const [product, otherProduct] = scope.products;
  const [site] = scope.sites;
  const category = fixture.ancestors('PRODUCT', product.code)[0]?.name ?? '';
  const otherCategory = fixture.ancestors('PRODUCT', otherProduct.code)[0]?.name ?? '';
  const region = fixture.ancestors('LOCATION', site.code)[0]?.name ?? '';
  const [web, stores] = CHANNELS;
  const plan = (path: readonly string[], period: string) => cell(page, MEASURE, path, period);
  const channelPath = (channel: (typeof CHANNELS)[number]) => [
    category,
    region,
    GROUP_OF[channel.name] ?? '',
    channel.name,
  ];

  await openWorksheet(page, WORKSHEET);
  await setDepth(page, 'Time', 'Month');
  // Expanded: a row for every channel of every group of every region of every category.
  await setDepth(page, 'Row', 'Channel');
  for (const channel of CHANNELS) {
    const january = await reveal(plan(channelPath(channel), 'Jan 2026'));
    expect(await valueOf(january)).toBeNull();
  }

  // Plan for one channel: the measure has no values yet, so the month spreads equally.
  const edit = async (channel: (typeof CHANNELS)[number], value: number) => {
    const target = await reveal(plan(channelPath(channel), 'Jan 2026'));
    await target.click();
    await page.keyboard.press('Enter');
    await page.keyboard.type(String(value));
    await page.keyboard.press('Enter');
    const confirmation = page.getByRole('dialog').filter({ hasText: 'Spread' });
    await expect(confirmation).toContainText(
      new RegExp(`Spread ${String(value)} across [\\d,]+ leaf cells`),
    );
    await confirmation.getByRole('button', { name: 'Apply' }).click();
    await expectValue(plan(channelPath(channel), 'Jan 2026'), value);
  };
  await edit(web, 400);
  await edit(stores, 100);

  // The group row above them adds the two channels up; the other group has no plan.
  await setDepth(page, 'Row', 'GROUP');
  const direct = [category, region, web.group];
  await expectValue(await reveal(plan(direct, 'Jan 2026')), 500);
  expect(await valueOf(await reveal(plan([category, region, 'PARTNER'], 'Jan 2026')))).toBeNull();

  // Partly collapsed: one category folds back over its regions and keeps its total.
  await setDepth(page, 'Row', 'Channel');
  await (
    await reveal(page.getByRole('button', { name: `Collapse ${otherCategory}`, exact: true }))
  ).click();
  await expect(
    grid(page).getByRole('rowheader', {
      name: new RegExp(`^${otherCategory}, Product Category, collapsed`),
    }),
  ).toBeVisible();
  await expectValue(await reveal(plan(channelPath(web), 'Jan 2026')), 400);

  // Fully collapsed: the category and the All row carry the same 500.
  await setDepth(page, 'Row', 'Category');
  await expectValue(await reveal(plan([category], 'Jan 2026')), 500);
  await setDepth(page, 'Row', 'All');
  await expectValue(plan(['All'], 'Jan 2026'), 500);

  // The plan is stored: a fresh load shows it.
  await page.reload();
  await expect(grid(page)).toBeVisible();
  await setDepth(page, 'Time', 'Month');
  await setDepth(page, 'Row', 'Channel');
  await expectValue(await reveal(plan(channelPath(web), 'Jan 2026')), 400);
  await expectValue(await reveal(plan(channelPath(stores), 'Jan 2026')), 100);
});
