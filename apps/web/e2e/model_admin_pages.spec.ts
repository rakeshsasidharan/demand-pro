import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import {
  LONG_DIMENSION_NAME,
  LONG_MEASURE_NAME,
  LONG_SCENARIO_NAME,
  LONG_WORKSHEET_NAME,
  SHORT_NAMES_MODEL,
  SHORT_NAMES_WORKSHEETS,
  useModelAdmin,
} from './support/model_admin';
import { expect, test } from './support/test';

/**
 * The measure, worksheet and scenario admin pages (#119, UI spec §10.10): the three lists and
 * the two long forms. Layout checks at 1024 px, keyboard routes, an axe scan of each, and
 * screenshots at 1280 and 1024 px in light and dark mode.
 */

const PAGES = {
  'measures-list': {
    path: '/admin/measures',
    ready: (page: Page) => page.getByRole('table', { name: 'Measures' }),
  },
  'measure-form': {
    path: '/admin/measures/72',
    ready: (page: Page) => page.getByRole('form', { name: 'Measure definition' }),
  },
  'worksheets-list': {
    path: '/admin/worksheets',
    ready: (page: Page) => page.getByRole('table', { name: 'Worksheets' }),
  },
  'worksheet-form': {
    path: '/admin/worksheets/8',
    ready: (page: Page) => page.getByRole('form', { name: 'Worksheet definition' }),
  },
  'scenarios-list': {
    path: '/admin/scenarios',
    ready: (page: Page) => page.getByRole('table', { name: 'Scenarios' }),
  },
} as const;

type PageName = keyof typeof PAGES;

async function open(
  page: Page,
  name: PageName,
  data: { model?: unknown; worksheets?: unknown } = {},
): Promise<void> {
  await useModelAdmin(page, data);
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

/** The row of a table that holds `text`. */
const rowOf = (page: Page, table: string, text: string) =>
  page.getByRole('table', { name: table }).locator('tbody tr').filter({ hasText: text });

test.describe('at 1024 px', () => {
  test.use({ viewport: { width: 1024, height: 800 } });

  test('the measure list keeps every row on one line and truncates a long name', async ({
    page,
  }) => {
    await open(page, 'measures-list');
    const rows = page.getByRole('table', { name: 'Measures' }).locator('tbody tr');
    await expect(rows).toHaveCount(4);
    expect(new Set(await heights(rows)).size).toBe(1);
    const long = page.getByRole('link', { name: LONG_MEASURE_NAME });
    expect(await isTruncated(long)).toBe(true);
    await long.hover();
    await expect(page.getByRole('tooltip')).toHaveText(LONG_MEASURE_NAME);
    await expect(
      page.getByRole('button', { name: `Actions for ${LONG_MEASURE_NAME}` }),
    ).toBeInViewport();
    await expect(page.getByRole('link', { name: 'New measure' })).toBeInViewport();
  });

  test('the worksheet list keeps every row on one line and truncates a long name', async ({
    page,
  }) => {
    await open(page, 'worksheets-list');
    const rows = page.getByRole('table', { name: 'Worksheets' }).locator('tbody tr');
    await expect(rows).toHaveCount(2);
    expect(new Set(await heights(rows)).size).toBe(1);
    const long = page.getByRole('link', { name: LONG_WORKSHEET_NAME });
    expect(await isTruncated(long)).toBe(true);
    await long.hover();
    await expect(page.getByRole('tooltip')).toHaveText(LONG_WORKSHEET_NAME);
    await expect(
      page.getByRole('button', { name: `Actions for ${LONG_WORKSHEET_NAME}` }),
    ).toBeInViewport();
  });

  test('the scenario list keeps names, codes and status badges on one line', async ({ page }) => {
    await open(page, 'scenarios-list');
    const rows = page.getByRole('table', { name: 'Scenarios' }).locator('tbody tr');
    await expect(rows).toHaveCount(4);
    expect(new Set(await heights(rows)).size).toBe(1);
    const name = rowOf(page, 'Scenarios', LONG_SCENARIO_NAME).locator('td').first().locator('span');
    expect(await isTruncated(name.first())).toBe(true);
    await name.first().hover();
    await expect(page.getByRole('tooltip')).toHaveText(LONG_SCENARIO_NAME);
    const code = rowOf(page, 'Scenarios', LONG_SCENARIO_NAME)
      .locator('td')
      .nth(1)
      .locator('span.truncate');
    expect(await isTruncated(code)).toBe(true);
    await expect(
      page.getByRole('button', { name: `Actions for ${LONG_SCENARIO_NAME}` }),
    ).toBeInViewport();
    await expect(page.getByRole('button', { name: 'New scenario' })).toBeInViewport();
  });

  test('measure form: override rows keep their rule picker and menu inside the row', async ({
    page,
  }) => {
    await open(page, 'measure-form');
    const items = page.getByRole('list', { name: 'Per-dimension overrides' }).getByRole('listitem');
    await expect(items).toHaveCount(2);
    expect(new Set(await heights(items)).size).toBe(1);
    const long = items.filter({ hasText: LONG_DIMENSION_NAME });
    expect(await isTruncated(long.locator('[data-slot="item-title"] span').first())).toBe(true);
    const row = await long.boundingBox();
    const select = await long.getByLabel(`Rule for ${LONG_DIMENSION_NAME}`).boundingBox();
    const menu = await long
      .getByRole('button', { name: `Actions for ${LONG_DIMENSION_NAME} override` })
      .boundingBox();
    if (row === null || select === null || menu === null) throw new Error('row is not laid out');
    // Side by side, in order, and inside the row's border.
    expect(select.x + select.width).toBeLessThanOrEqual(menu.x);
    expect(menu.x + menu.width).toBeLessThanOrEqual(row.x + row.width);
    expect(select.y).toBeGreaterThanOrEqual(row.y);
    expect(select.y + select.height).toBeLessThanOrEqual(row.y + row.height);
  });

  test('measure form: the footer stays in view while the form scrolls', async ({ page }) => {
    await open(page, 'measure-form');
    const save = page.getByRole('button', { name: 'Save measure' });
    await expect(save).toBeInViewport();
    await page.getByRole('heading', { level: 2, name: 'Number format' }).scrollIntoViewIfNeeded();
    await expect(save).toBeInViewport();
    await page.getByLabel('Measure name').fill('Closing stock (units)');
    await expect(page.getByText('Unsaved changes')).toBeVisible();
    const preview = await page.getByRole('table', { name: 'Format preview' }).boundingBox();
    if (preview === null) throw new Error('preview is not laid out');
    expect(preview.width).toBeGreaterThan(200);
  });

  test('measure form: the header truncates a long name and keeps its menu beside it', async ({
    page,
  }) => {
    await useModelAdmin(page);
    await page.goto('/admin/measures/73');
    const title = page.getByRole('heading', { level: 1 });
    await expect(title).toHaveText(`Edit ${LONG_MEASURE_NAME}`);
    expect(await isTruncated(title)).toBe(true);
    const actions = page.getByRole('button', { name: `Actions for ${LONG_MEASURE_NAME}` });
    const titleBox = await title.boundingBox();
    const actionsBox = await actions.boundingBox();
    if (titleBox === null || actionsBox === null) throw new Error('header is not laid out');
    expect(actionsBox.y).toBeLessThan(titleBox.y + titleBox.height);
    await expect(actions).toBeInViewport();
  });

  test('worksheet form: the nesting order rows share one height and truncate a long dimension', async ({
    page,
  }) => {
    await open(page, 'worksheet-form');
    const items = page.getByRole('list', { name: 'Row nesting order' }).getByRole('listitem');
    await expect(items).toHaveCount(3);
    expect(new Set(await heights(items)).size).toBe(1);
    expect(
      await isTruncated(
        items.filter({ hasText: LONG_DIMENSION_NAME }).locator('[data-slot="item-title"] span'),
      ),
    ).toBe(true);
    const title = page.getByRole('heading', { level: 1 });
    expect(await isTruncated(title)).toBe(true);
    const openLink = page.getByRole('link', { name: 'Open this worksheet' });
    const menu = page.getByRole('button', { name: `Actions for ${LONG_WORKSHEET_NAME}` });
    await expect(openLink).toBeInViewport();
    await expect(menu).toBeInViewport();
  });
});

test.describe('keyboard', () => {
  test('a scenario menu opens from the keyboard and a dialog gives focus back to it', async ({
    page,
  }) => {
    await open(page, 'scenarios-list');
    const actions = page.getByRole('button', { name: 'Actions for Upside' });
    await actions.focus();
    await expect(actions).toBeFocused();
    await page.keyboard.press('Enter');
    // Opened from the keyboard, the menu focuses its first item.
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Rename Upside' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Scenario code')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
    await expect(page.locator('[aria-hidden="true"][data-aria-hidden]')).toHaveCount(0);
  });

  test('archiving a scenario names it and says what happens, and cancelling returns focus', async ({
    page,
  }) => {
    await open(page, 'scenarios-list');
    const actions = page.getByRole('button', { name: 'Actions for Upside' });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Archive' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Archive scenario Upside?' });
    await expect(dialog).toContainText('hidden from the scenario selector');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
  });

  test('deleting a measure names it and the consequence, and cancelling returns focus', async ({
    page,
  }) => {
    await open(page, 'measures-list');
    const actions = page.getByRole('button', { name: 'Actions for Units' });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Delete measure Units?' });
    await expect(dialog).toContainText('cannot be undone');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
  });

  test('a measure override can be removed from the keyboard', async ({ page }) => {
    await open(page, 'measure-form');
    const items = page.getByRole('list', { name: 'Per-dimension overrides' }).getByRole('listitem');
    await expect(items).toHaveCount(2);
    const actions = page.getByRole('button', { name: 'Actions for Time override' });
    await actions.focus();
    await expect(actions).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Remove override' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(items).toHaveCount(1);
  });
});

test.describe('accessibility', () => {
  for (const name of Object.keys(PAGES) as PageName[]) {
    test(`the ${name} page has no serious or critical violations`, async ({ page }) => {
      await open(page, name);
      expect(await blockingViolations(page)).toEqual([]);
    });
  }

  test('the new scenario dialog has no serious or critical violations', async ({ page }) => {
    await open(page, 'scenarios-list');
    await page.getByRole('button', { name: 'New scenario' }).click();
    await expect(page.getByRole('dialog', { name: 'New scenario' })).toBeVisible();
    expect(await blockingViolations(page)).toEqual([]);
  });
});

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [1280, 1024] as const) {
    test.describe(`model admin pages at ${width}px in ${colorScheme} mode`, () => {
      test.use({ colorScheme, viewport: { width, height: 800 } });

      for (const name of Object.keys(PAGES) as PageName[]) {
        test(`${name} looks as designed`, async ({ page }) => {
          await open(
            page,
            name,
            name === 'worksheet-form'
              ? { model: SHORT_NAMES_MODEL, worksheets: SHORT_NAMES_WORKSHEETS }
              : {},
          );
          await page.evaluate(() => document.fonts.ready);
          await page.mouse.move(width - 20, 790);
          await page.waitForTimeout(300);
          await expect(page).toHaveScreenshot(`model-admin-${name}-${width}-${colorScheme}.png`, {
            fullPage: true,
          });
        });
      }
    });
  }
}
