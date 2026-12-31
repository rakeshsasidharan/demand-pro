import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { LONG_SERVER_NAME, useAttributeModel } from './support/attribute_admin';
import { expect, test } from './support/test';

/**
 * The admin pages on an attribute-format model (#233, UI spec §10.10): the dimension list, the
 * dimension detail's Attributes, Members and Import tabs, the time dimension and the worksheet
 * form with row attributes. Layout checks at 1024 px, keyboard routes, an axe scan of each, and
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
