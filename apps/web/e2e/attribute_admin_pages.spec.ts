import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { LONG_SERVER_NAME, SERVER_ITEMS, useAttributeModel } from './support/attribute_admin';
import { expect, test } from './support/test';

/**
 * The admin pages on an attribute-format model (#233, UI spec §10.10): the dimension list, the
 * dimension detail's Attributes, Members and Import tabs, the value list of an attribute (#226),
 * the time dimension and the worksheet form with row attributes. Layout checks at 1024 px, keyboard routes, an axe scan of each, and
 * screenshots at 1280 and 1024 px in light and dark mode.
 */

const PAGES = {
  list: {
    path: '/admin/dimensions',
    ready: (page: Page) => page.getByRole('table', { name: 'Dimensions' }),
  },
  attributes: {
    path: '/admin/dimensions/1',
    ready: (page: Page) => page.getByRole('list', { name: 'Attributes' }),
  },
  members: {
    path: '/admin/dimensions/1?tab=members',
    ready: (page: Page) => page.getByRole('table', { name: 'Server Type main items' }),
  },
  import: {
    path: '/admin/dimensions/1?tab=import',
    ready: (page: Page) => page.getByLabel('Main items CSV file'),
  },
  values: {
    path: '/admin/dimensions/1/attributes/12',
    ready: (page: Page) => page.getByRole('table', { name: 'Vendor values' }),
  },
  time: {
    path: '/admin/dimensions/9',
    ready: (page: Page) => page.getByRole('list', { name: 'Time levels' }),
  },
  'worksheet-form': {
    path: '/admin/worksheets/7',
    ready: (page: Page) => page.getByRole('list', { name: 'Row attributes, outermost first' }),
  },
} as const;

type PageName = keyof typeof PAGES;

async function open(page: Page, name: PageName): Promise<void> {
  await useAttributeModel(page);
  await page.goto(PAGES[name].path);
  await expect(PAGES[name].ready(page)).toBeVisible();
}

/** Whether the element's text is cut off. */
async function isTruncated(locator: Locator): Promise<boolean> {
  return locator.evaluate((element) => element.scrollWidth > element.clientWidth);
}

async function heights(locator: Locator): Promise<number[]> {
  return locator.evaluateAll((elements) =>
    elements.map((element) => Math.round(element.getBoundingClientRect().height)),
  );
}

async function blockingViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return results.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(' ')),
    }));
}

test.describe('at 1024 px', () => {
  test.use({ viewport: { width: 1024, height: 800 } });

  test('the list shows each dimension with its attributes and main item count', async ({
    page,
  }) => {
    await open(page, 'list');
    const rows = page.getByRole('table', { name: 'Dimensions' }).locator('tbody tr');
    await expect(rows).toHaveCount(3);
    expect(new Set(await heights(rows)).size).toBe(1);
    const server = rows.filter({ hasText: 'SERVER' });
    await expect(server).toContainText('3 attributes');
    await expect(server).toContainText('40');
    await server.getByText('3 attributes').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Family, Sockets, Vendor');
  });

  test('the attributes keep one height, the main item first', async ({ page }) => {
    await open(page, 'attributes');
    const rows = page.getByRole('list', { name: 'Attributes' }).getByRole('listitem');
    await expect(rows).toHaveCount(4);
    expect(new Set(await heights(rows)).size).toBe(1);
    await expect(rows.first()).toContainText('Server TypeMain item40 main items');
    await expect(page.getByRole('button', { name: 'Add attribute' })).toBeInViewport();
  });

  test('the members table draws 40 px rows, scrolls inside the card and truncates names', async ({
    page,
  }) => {
    await open(page, 'members');
    const table = PAGES.members.ready(page);
    const rows = table.locator('tbody tr[aria-rowindex]');
    expect(new Set(await heights(rows)).size).toBe(1);
    expect((await heights(rows))[0]).toBe(40);
    // Only the rows in view (and a few more) are drawn.
    expect(await rows.count()).toBeLessThan(40);
    const long = table.getByText(LONG_SERVER_NAME);
    expect(await isTruncated(long)).toBe(true);
    await expect(page.getByRole('status').filter({ hasText: '40 main items' })).toBeVisible();
    // The card's own scroll area, around the table's horizontal scroll wrapper.
    const scroller = table.locator('xpath=ancestor::div[contains(@class, "overflow-y-auto")][1]');
    await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
    await expect(table.getByText(/-40$/)).toBeVisible();
  });

  test('picking a value asks first and sends only that attribute', async ({ page }) => {
    await open(page, 'members');
    let body: unknown;
    await page.route('**/api/admin/dimensions/1/members/1001', async (route) => {
      body = route.request().postDataJSON();
      await route.fulfill({ json: { data: { id: '1001' }, modelVersion: 4 } });
    });
    const picker = page.getByRole('combobox', { name: /^Vendor of GENOA-2S-64C-02$/ });
    await picker.click();
    await page.getByPlaceholder('Search vendor by description or code').fill('corvid');
    await page.getByRole('option', { name: /Corvid Hardware/ }).click();
    const confirm = page.getByRole('alertdialog', {
      name: 'Move GENOA-2S-64C-02 from Beta Systems to Corvid Hardware?',
    });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Move GENOA-2S-64C-02' }).click();
    await expect(confirm).toBeHidden();
    expect(body).toEqual({ values: { '12': '1203' } });
  });

  test('the value list keeps one row height, with the blank value fixed and the page in view', async ({
    page,
  }) => {
    await open(page, 'values');
    const rows = PAGES.values.ready(page).locator('tbody tr');
    await expect(rows).toHaveCount(4);
    expect(new Set(await heights(rows)).size).toBe(1);
    await expect(rows.first()).toContainText('Blank');
    await expect(rows.first().getByRole('button')).toHaveCount(0);
    await expect(rows.nth(1)).toContainText('Altos Computing');
    await expect(page.getByRole('button', { name: 'Add value' })).toBeInViewport();
    await expect(page.getByLabel('Vendor values CSV file')).toBeAttached();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test('a value added on the attribute page can be picked for a main item', async ({ page }) => {
    await useAttributeModel(page);
    let created: unknown;
    const extra = { id: '1204', code: 'DELTA', description: 'Delta Works' };
    const withValue = () => ({
      ...SERVER_ITEMS,
      attributes: SERVER_ITEMS.attributes.map((attribute) =>
        attribute.id !== '12' || created === undefined
          ? attribute
          : {
              ...attribute,
              values: {
                ids: [...attribute.values.ids, extra.id],
                codes: [...attribute.values.codes, extra.code],
                descriptions: [...attribute.values.descriptions, extra.description],
                sortOrder: [...attribute.values.sortOrder, attribute.values.sortOrder.length],
              },
            },
      ),
    });
    await page.route(/\/api\/dimensions\/1\/members$/, (route) =>
      route.fulfill({ json: withValue() }),
    );
    await page.route('**/api/admin/dimensions/1/attributes/12/values', async (route) => {
      created = route.request().postDataJSON();
      await route.fulfill({ status: 201, json: { data: extra, modelVersion: 4 } });
    });
    let moved: unknown;
    await page.route('**/api/admin/dimensions/1/members/1001', async (route) => {
      moved = route.request().postDataJSON();
      await route.fulfill({ json: { data: { id: '1001' }, modelVersion: 5 } });
    });

    await page.goto(PAGES.values.path);
    await expect(PAGES.values.ready(page)).toBeVisible();
    await page.getByRole('button', { name: 'Add value' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add Vendor value' });
    await dialog.getByLabel('Code').fill('DELTA');
    await dialog.getByLabel('Description').fill('Delta Works');
    await dialog.getByRole('button', { name: 'Add value' }).click();
    await expect(dialog).toBeHidden();
    expect(created).toEqual({ code: 'DELTA', description: 'Delta Works' });
    await expect(PAGES.values.ready(page).getByText('Delta Works')).toBeVisible();

    await page.getByRole('link', { name: 'Server', exact: true }).first().click();
    await page.getByRole('tab', { name: 'Members' }).click();
    await page.getByRole('combobox', { name: /^Vendor of GENOA-2S-64C-02$/ }).click();
    await page.getByPlaceholder('Search vendor by description or code').fill('delta');
    await page.getByRole('option', { name: /Delta Works/ }).click();
    const confirm = page.getByRole('alertdialog', {
      name: 'Move GENOA-2S-64C-02 from Beta Systems to Delta Works?',
    });
    await confirm.getByRole('button', { name: 'Move GENOA-2S-64C-02' }).click();
    await expect(confirm).toBeHidden();
    expect(moved).toEqual({ values: { '12': '1204' } });
  });

  test('the worksheet form lists the row attributes with their dimension badges', async ({
    page,
  }) => {
    await open(page, 'worksheet-form');
    const rows = PAGES['worksheet-form'].ready(page).getByRole('listitem');
    await expect(rows).toHaveCount(4);
    expect(new Set(await heights(rows)).size).toBe(1);
    await expect(rows.nth(2)).toContainText('Region');
    await expect(rows.nth(2)).toContainText('Site');
    await expect(page.getByLabel('Rows show down to')).toHaveValue('2');
  });
});

test.describe('keyboard', () => {
  test('Edit values opens the value list, by keyboard', async ({ page }) => {
    await open(page, 'attributes');
    await page.getByRole('button', { name: 'Actions for Vendor' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Edit values' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/admin\/dimensions\/1\/attributes\/12$/);
    await expect(PAGES.values.ready(page)).toBeVisible();
  });

  test('the tabs move with the arrow keys and keep the tab in the address', async ({ page }) => {
    await open(page, 'attributes');
    await page.getByRole('tab', { name: 'Attributes' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Members' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page).toHaveURL(/\?tab=members$/);
    await expect(PAGES.members.ready(page)).toBeVisible();
  });

  test('a row attribute moves with its menu, by keyboard', async ({ page }) => {
    await open(page, 'worksheet-form');
    await page.getByRole('button', { name: 'Actions for Vendor' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Move up' }).focus();
    await page.keyboard.press('Enter');
    const rows = PAGES['worksheet-form'].ready(page).getByRole('listitem');
    await expect(rows.first()).toContainText('Vendor');
  });
});

test.describe('accessibility', () => {
  for (const name of Object.keys(PAGES) as PageName[]) {
    test(`the ${name} page has no serious or critical violations`, async ({ page }) => {
      await open(page, name);
      expect(await blockingViolations(page)).toEqual([]);
    });
  }
});

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [1280, 1024] as const) {
    test.describe(`attribute admin pages at ${width}px in ${colorScheme} mode`, () => {
      test.use({ colorScheme, viewport: { width, height: 800 } });

      for (const name of Object.keys(PAGES) as PageName[]) {
        test(`${name} looks as designed`, async ({ page }) => {
          await open(page, name);
          await page.evaluate(() => document.fonts.ready);
          await page.mouse.move(width - 20, 790);
          await page.waitForTimeout(300);
          await expect(page).toHaveScreenshot(
            `attribute-admin-${name}-${width}-${colorScheme}.png`,
            { fullPage: true },
          );
        });
      }
    });
  }
}
