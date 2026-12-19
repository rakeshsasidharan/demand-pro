import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import {
  LONG_DIMENSION_NAME,
  LONG_MEMBER_NAME,
  useDimensionModel,
} from './support/dimension_admin';
import { expect, test } from './support/test';

/**
 * The dimension admin pages (#117, UI spec §10.10): the list, and the detail page's Levels,
 * Members and Import tabs. Layout checks at 1024 px, keyboard routes, an axe scan of each, and
 * screenshots at 1280 and 1024 px in light and dark mode.
 */

const PAGES = {
  list: {
    path: '/admin/dimensions',
    ready: (page: Page) => page.getByRole('table', { name: 'Dimensions' }),
  },
  levels: {
    path: '/admin/dimensions/product',
    ready: (page: Page) => page.getByRole('list', { name: 'Levels, top to leaf' }),
  },
  members: {
    path: '/admin/dimensions/product?tab=members',
    ready: (page: Page) => page.getByRole('tree', { name: 'Product members' }),
  },
  import: {
    path: '/admin/dimensions/product?tab=import',
    ready: (page: Page) => page.getByLabel('Members CSV file'),
  },
} as const;

async function open(page: Page, name: keyof typeof PAGES): Promise<void> {
  await useDimensionModel(page);
  await page.goto(PAGES[name].path);
  await expect(PAGES[name].ready(page)).toBeVisible();
}

/** Whether the element's text is cut off, so it needs its tooltip. */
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

  test('the list keeps every row on one line and truncates a long name, with a tooltip', async ({
    page,
  }) => {
    await open(page, 'list');
    const rows = page.getByRole('table', { name: 'Dimensions' }).locator('tbody tr');
    await expect(rows).toHaveCount(4);
    const rowHeights = await heights(rows);
    expect(new Set(rowHeights).size).toBe(1);
    const long = page.getByRole('link', { name: LONG_DIMENSION_NAME });
    expect(await isTruncated(long)).toBe(true);
    await long.hover();
    await expect(page.getByRole('tooltip')).toHaveText(LONG_DIMENSION_NAME);
    // The actions stay in view: nothing pushes them off the row.
    const actions = page.getByRole('button', { name: `Actions for ${LONG_DIMENSION_NAME}` });
    await expect(actions).toBeInViewport();
  });

  test('the detail header truncates a long name and keeps its actions beside it', async ({
    page,
  }) => {
    await useDimensionModel(page);
    await page.goto('/admin/dimensions/segment');
    const title = page.getByRole('heading', { level: 1 });
    await expect(title).toHaveText(LONG_DIMENSION_NAME);
    expect(await isTruncated(title)).toBe(true);
    const actions = page.getByRole('button', { name: `Actions for ${LONG_DIMENSION_NAME}` });
    const titleBox = await title.boundingBox();
    const actionsBox = await actions.boundingBox();
    if (titleBox === null || actionsBox === null) throw new Error('header is not laid out');
    // Same line: the actions start above the title's bottom edge.
    expect(actionsBox.y).toBeLessThan(titleBox.y + titleBox.height);
  });

  test('level rows have one fixed height, and an inline rename does not change it', async ({
    page,
  }) => {
    await useDimensionModel(page);
    await page.goto('/admin/dimensions/segment');
    const items = page.getByRole('list', { name: 'Levels, top to leaf' }).getByRole('listitem');
    await expect(items).toHaveCount(2);
    const before = await heights(items);
    expect(before).toEqual([72, 72]);
    expect(await isTruncated(items.first().locator('[data-slot="item-title"] span').first())).toBe(
      true,
    );
    await page.getByRole('button', { name: 'Actions for Segment', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const input = page.getByLabel('Name of level Segment');
    await expect(input).toBeFocused();
    expect(await heights(items)).toEqual(before);
    await page.keyboard.press('Escape');
    await expect(input).toBeHidden();
    await expect(
      page.getByRole('button', { name: 'Actions for Segment', exact: true }),
    ).toBeFocused();
  });

  test('member rows are 32 px, truncate a long name and show their actions on hover', async ({
    page,
  }) => {
    await open(page, 'members');
    await page.getByRole('button', { name: 'Expand all' }).click();
    const rows = page.getByRole('treeitem');
    await expect(rows).toHaveCount(11);
    expect(new Set(await heights(rows))).toEqual(new Set([32]));
    const long = page.getByRole('button', { name: `Select ${LONG_MEMBER_NAME}` });
    expect(await isTruncated(long.locator('span'))).toBe(true);
    const actions = page.getByRole('button', { name: `Actions for ${LONG_MEMBER_NAME}` });
    // The menu button's wrapper is see-through until the row is hovered or focused.
    await expect(actions.locator('..')).toHaveCSS('opacity', '0');
    await long.hover();
    await expect(actions.locator('..')).toHaveCSS('opacity', '1');
    await expect(actions).toBeInViewport();
  });

  test('every member row keeps its name readable at the deepest level', async ({ page }) => {
    await open(page, 'members');
    await page.getByRole('button', { name: 'Expand all' }).click();
    const names = page.getByRole('tree').getByRole('button', { name: /^Select / });
    const widths = await names.evaluateAll((buttons) =>
      buttons.map((button) => button.getBoundingClientRect().width),
    );
    expect(widths.length).toBeGreaterThan(0);
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(80);
  });

  test('the attributes card moves below the tree when the sidebar leaves too little room', async ({
    page,
  }) => {
    await open(page, 'members');
    await page.getByRole('button', { name: 'Expand all' }).click();
    await page.getByRole('button', { name: `Select ${LONG_MEMBER_NAME}` }).click();
    const card = page.getByRole('region', { name: `Attributes of ${LONG_MEMBER_NAME}` });
    await expect(card).toBeVisible();
    await expect(card.getByLabel('Value of colour')).toHaveValue('orange');
    const tree = await page.getByRole('tree').boundingBox();
    const attributes = await card.boundingBox();
    if (tree === null || attributes === null) throw new Error('members tab is not laid out');
    expect(attributes.y).toBeGreaterThan(tree.y + tree.height);
  });
});

test.describe('at 1280 px', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the attributes card stays beside the tree and fits a long member name', async ({
    page,
  }) => {
    await open(page, 'members');
    await page.getByRole('button', { name: 'Expand all' }).click();
    await page.getByRole('button', { name: `Select ${LONG_MEMBER_NAME}` }).click();
    const card = page.getByRole('region', { name: `Attributes of ${LONG_MEMBER_NAME}` });
    await expect(card).toBeVisible();
    await expect(card.getByLabel('Value of colour')).toHaveValue('orange');
    const tree = await page.getByRole('tree').boundingBox();
    const attributes = await card.boundingBox();
    if (tree === null || attributes === null) throw new Error('members tab is not laid out');
    expect(attributes.x).toBeGreaterThan(tree.x + tree.width);
    expect(attributes.width).toBe(352);
  });
});

test.describe('keyboard', () => {
  test('a row menu opens from the keyboard and a dialog gives focus back to it', async ({
    page,
  }) => {
    await open(page, 'list');
    const actions = page.getByRole('button', { name: 'Actions for Product' });
    await actions.focus();
    await expect(actions).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Rename Product' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Dimension name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
    // Nothing is left hidden from assistive technology once the dialog has gone.
    await expect(page.getByRole('heading', { level: 1, name: 'Dimensions' })).toBeVisible();
    await expect(page.locator('[aria-hidden="true"][data-aria-hidden]')).toHaveCount(0);
  });

  test('a delete confirmation names the object and returns focus on cancel', async ({ page }) => {
    await open(page, 'levels');
    const actions = page.getByRole('button', { name: 'Actions for Item' });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Delete level Item?' });
    await expect(dialog).toContainText('4 members at this level and their values will be deleted.');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
  });

  test('the tabs move with the arrow keys and keep the open tab in the address', async ({
    page,
  }) => {
    await open(page, 'levels');
    await page.getByRole('tab', { name: 'Levels' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Members' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page).toHaveURL(/\?tab=members$/);
    await expect(PAGES.members.ready(page)).toBeVisible();
  });
});

test.describe('accessibility', () => {
  for (const name of Object.keys(PAGES) as Array<keyof typeof PAGES>) {
    test(`the ${name} page has no serious or critical violations`, async ({ page }) => {
      await open(page, name);
      expect(await blockingViolations(page)).toEqual([]);
    });
  }
});

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [1280, 1024] as const) {
    test.describe(`dimension pages at ${width}px in ${colorScheme} mode`, () => {
      test.use({ colorScheme, viewport: { width, height: 800 } });

      for (const name of Object.keys(PAGES) as Array<keyof typeof PAGES>) {
        test(`${name} looks as designed`, async ({ page }) => {
          await open(page, name);
          if (name === 'members') {
            await page.getByRole('button', { name: 'Expand all' }).click();
            await page.getByRole('button', { name: `Select ${LONG_MEMBER_NAME}` }).click();
          }
          await page.evaluate(() => document.fonts.ready);
          await page.mouse.move(width - 20, 790);
          await page.waitForTimeout(300);
          await expect(page).toHaveScreenshot(`dimension-${name}-${width}-${colorScheme}.png`, {
            fullPage: true,
          });
        });
      }
    });
  }
}
