import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import {
  LONG_CUBE_NAME,
  LONG_WORKSHEET_NAME,
  useGeneralModel,
  useWorksheetList,
} from './support/general_pages';
import type { Scenario } from './support/fake_backend';
import { expect, test } from './support/test';

/**
 * The time, cube and general pages (#118, UI spec §10.10): the worksheet list, the admin
 * overview, Time, Cubes and a cube, and the sign-in, not-found, error and waking-up pages.
 * Layout checks at 1024 px, keyboard routes, an axe scan of each, and screenshots at 1280 and
 * 1024 px in light and dark mode.
 */

interface PageSpec {
  readonly path: string;
  readonly scenario?: Scenario;
  /** Sets up the fake backend for the page, on top of the default one. */
  readonly prepare?: (page: Page) => Promise<unknown>;
  readonly ready: (page: Page) => Locator;
}

const never = (page: Page) => page.route('**/api/worksheets', () => undefined);

const PAGES: Record<string, PageSpec> = {
  worksheets: {
    path: '/',
    prepare: useWorksheetList,
    ready: (page) => page.getByRole('list', { name: 'Worksheets', exact: true }),
  },
  'worksheets-loading': {
    path: '/',
    prepare: never,
    ready: (page) => page.getByRole('status').filter({ hasText: 'Loading worksheets' }),
  },
  admin: {
    path: '/admin',
    prepare: useWorksheetList,
    ready: (page) => page.getByRole('list', { name: 'Admin areas' }).getByText('2025–2030'),
  },
  time: {
    path: '/admin/time',
    prepare: useGeneralModel,
    ready: (page) => page.getByRole('table', { name: 'Generated years' }),
  },
  cubes: {
    path: '/admin/cubes',
    prepare: useGeneralModel,
    ready: (page) => page.getByRole('table', { name: 'Cubes' }),
  },
  cube: {
    path: '/admin/cubes/demand',
    prepare: useGeneralModel,
    ready: (page) => page.getByRole('table', { name: 'Intersections' }),
  },
  'cube-long': {
    path: '/admin/cubes/segments',
    prepare: useGeneralModel,
    ready: (page) => page.getByRole('table', { name: 'Intersections' }),
  },
  'sign-in': {
    path: '/signed-out',
    scenario: { kind: 'signed_out' },
    ready: (page) => page.getByRole('link', { name: 'Sign in with Google' }),
  },
  'not-found': {
    path: '/nowhere',
    ready: (page) => page.getByRole('heading', { level: 1, name: 'Page not found' }),
  },
  error: {
    path: '/',
    prepare: (page) =>
      page.route('**/api/health', (route) =>
        route.fulfill({
          status: 500,
          json: { error: { code: 'internal_error', message: 'The server had a problem.' } },
        }),
      ),
    ready: (page) =>
      page.getByRole('heading', { level: 1, name: 'DemandPro could not be reached' }),
  },
  waking: {
    path: '/',
    scenario: { kind: 'backend_down' },
    ready: (page) => page.getByRole('heading', { level: 1, name: 'Loading DemandPro…' }),
  },
};

async function open(page: Page, name: keyof typeof PAGES): Promise<void> {
  const spec = PAGES[name] as PageSpec;
  await spec.prepare?.(page);
  await page.goto(spec.path);
  await expect(spec.ready(page)).toBeVisible();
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

async function blockingViolations(page: Page, disableRules: string[] = []) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .disableRules(disableRules)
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

  test('the worksheet cards sit two to a row, truncate a long name and have one height', async ({
    page,
  }) => {
    await open(page, 'worksheets');
    const cards = page.getByRole('list', { name: 'Worksheets', exact: true }).getByRole('listitem');
    await expect(cards).toHaveCount(5);
    const boxes = await cards.evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, height } = element.getBoundingClientRect();
        return { x: Math.round(x), y: Math.round(y), height: Math.round(height) };
      }),
    );
    expect(boxes[1]?.y).toBe(boxes[0]?.y);
    expect(boxes[1]?.x).toBeGreaterThan(boxes[0]?.x ?? 0);
    expect(boxes[2]?.y).toBeGreaterThan(boxes[0]?.y ?? 0);
    expect(new Set(boxes.map((box) => box.height)).size).toBe(1);
    const long = page.getByRole('link', { name: LONG_WORKSHEET_NAME });
    expect(await isTruncated(long)).toBe(true);
    await long.hover();
    await expect(page.getByRole('tooltip')).toHaveText(LONG_WORKSHEET_NAME);
  });

  test('clicking anywhere on a worksheet card opens it', async ({ page }) => {
    await open(page, 'worksheets');
    const card = page
      .getByRole('list', { name: 'Worksheets', exact: true })
      .getByRole('listitem')
      .nth(1);
    const box = await card.boundingBox();
    if (box === null) throw new Error('the card is not laid out');
    await page.mouse.click(box.x + box.width - 16, box.y + box.height - 16);
    await expect(page).toHaveURL(/\/worksheets\/8$/);
  });

  test('the search box filters the cards', async ({ page }) => {
    await open(page, 'worksheets');
    await page.getByRole('searchbox', { name: 'Search worksheets' }).fill('safety');
    await expect(
      page.getByRole('list', { name: 'Worksheets', exact: true }).getByRole('listitem'),
    ).toHaveCount(1);
  });

  test('the admin overview shows two cards to a row that are links all over', async ({ page }) => {
    await open(page, 'admin');
    const cards = page.getByRole('list', { name: 'Admin areas' }).getByRole('listitem');
    await expect(cards).toHaveCount(6);
    const ys = await cards.evaluateAll((elements) =>
      elements.map((element) => Math.round(element.getBoundingClientRect().y)),
    );
    expect(ys[1]).toBe(ys[0]);
    expect(ys[2]).toBeGreaterThan(ys[0] ?? 0);
    // Cards in a row are as tall as the tallest of them.
    const [first, second] = await heights(cards);
    expect(second).toBe(first);
    const box = await cards.nth(2).boundingBox();
    if (box === null) throw new Error('the card is not laid out');
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 12);
    await expect(page).toHaveURL(/\/admin\/cubes$/);
  });

  test('the time settings put each label beside its control, and mark the 53-week year', async ({
    page,
  }) => {
    await open(page, 'time');
    const label = page.getByText('Week starts on', { exact: true });
    const select = page.getByLabel('Week starts on');
    const labelBox = await label.boundingBox();
    const selectBox = await select.boundingBox();
    if (labelBox === null || selectBox === null) throw new Error('the form is not laid out');
    expect(selectBox.x).toBeGreaterThan(labelBox.x + labelBox.width);
    expect(Math.abs(selectBox.y - labelBox.y)).toBeLessThan(24);
    // Controls keep their short widths instead of stretching across the card.
    expect(selectBox.width).toBe(224);
    expect((await page.getByLabel('Last year of the horizon').boundingBox())?.width).toBe(128);
    const rows = page.getByRole('table', { name: 'Generated years' }).locator('tbody tr');
    await expect(rows).toHaveCount(6);
    expect(new Set(await heights(rows)).size).toBe(1);
    await expect(page.getByText('53 weeks')).toHaveCount(1);
    await expect(rows.filter({ hasText: '2026' }).getByText('53 weeks')).toBeVisible();
  });

  test('the cube list keeps every row on one line and truncates a long name, with a tooltip', async ({
    page,
  }) => {
    await open(page, 'cubes');
    const rows = page.getByRole('table', { name: 'Cubes' }).locator('tbody tr');
    await expect(rows).toHaveCount(3);
    expect(new Set(await heights(rows)).size).toBe(1);
    const long = page.getByRole('link', { name: LONG_CUBE_NAME });
    expect(await isTruncated(long)).toBe(true);
    await long.hover();
    await expect(page.getByRole('tooltip')).toHaveText(LONG_CUBE_NAME);
    await expect(
      page.getByRole('button', { name: `Actions for ${LONG_CUBE_NAME}` }),
    ).toBeInViewport();
    // Dimensions are badges on one line: Time ends the row and is in view.
    const longRow = rows.filter({ hasText: LONG_CUBE_NAME });
    await expect(longRow.getByText('Time', { exact: true })).toBeInViewport();
    await expect(longRow.getByText('+1')).toBeVisible();
  });

  test('the cube header truncates a long name and keeps its action beside it', async ({ page }) => {
    await open(page, 'cube-long');
    const title = page.getByRole('heading', { level: 1 });
    await expect(title).toHaveText(LONG_CUBE_NAME);
    expect(await isTruncated(title)).toBe(true);
    const rename = page.getByRole('button', { name: 'Rename cube' });
    const titleBox = await title.boundingBox();
    const renameBox = await rename.boundingBox();
    if (titleBox === null || renameBox === null) throw new Error('the header is not laid out');
    expect(renameBox.y).toBeLessThan(titleBox.y + titleBox.height);
    await expect(rename).toBeInViewport();
  });

  test('the dimension items of a cube have one height, with a truncated main item name', async ({
    page,
  }) => {
    await open(page, 'cube-long');
    const items = page.getByRole('list', { name: 'Cube dimensions' }).getByRole('listitem');
    await expect(items).toHaveCount(4);
    const [first, second, third] = (await heights(items)) as [number, number, number];
    expect(second).toBe(first);
    expect(third).toBe(first);
  });
});

test.describe('at 1280 px', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the admin cards sit three to a row, with their descriptions in full', async ({ page }) => {
    await open(page, 'admin');
    const cards = page.getByRole('list', { name: 'Admin areas' }).getByRole('listitem');
    const ys = await cards.evaluateAll((elements) =>
      elements.map((element) => Math.round(element.getBoundingClientRect().y)),
    );
    expect(ys.slice(0, 3)).toEqual([ys[0], ys[0], ys[0]]);
    expect(ys[3]).toBeGreaterThan(ys[0] ?? 0);
    const description = cards.first().locator('[data-slot="card-description"]');
    expect(await isTruncated(description)).toBe(false);
  });

  test('the worksheet cards sit three to a row', async ({ page }) => {
    await open(page, 'worksheets');
    const ys = await page
      .getByRole('list', { name: 'Worksheets', exact: true })
      .getByRole('listitem')
      .evaluateAll((elements) =>
        elements.map((element) => Math.round(element.getBoundingClientRect().y)),
      );
    expect(ys.slice(0, 3)).toEqual([ys[0], ys[0], ys[0]]);
    expect(ys[3]).toBeGreaterThan(ys[0] ?? 0);
  });
});

test.describe('keyboard', () => {
  test('a worksheet card is one tab stop with a visible ring, and Enter opens it', async ({
    page,
  }) => {
    await open(page, 'worksheets');
    const link = page.getByRole('link', { name: 'Demand review' }).and(page.locator('main a'));
    await link.focus();
    await expect(link).toBeFocused();
    const ring = await link
      .locator('xpath=ancestor::*[@data-slot="card"]')
      .evaluate((element) => getComputedStyle(element).boxShadow);
    expect(ring).not.toBe('none');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/worksheets\/7$/);
  });

  test('a cube row menu opens from the keyboard and a dialog gives focus back to it', async ({
    page,
  }) => {
    await open(page, 'cubes');
    const actions = page.getByRole('button', { name: 'Actions for Demand' });
    await actions.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Rename Demand' });
    await expect(dialog.getByLabel('Cube name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
    await expect(page.locator('[aria-hidden="true"][data-aria-hidden]')).toHaveCount(0);
  });

  test('New cube returns focus to its button, and a cube delete names the object', async ({
    page,
  }) => {
    await open(page, 'cubes');
    const create = page.getByRole('button', { name: 'New cube' });
    await create.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'New cube' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(create).toBeFocused();
    await page.getByRole('button', { name: 'Actions for Supply' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Delete cube Supply?' });
    await expect(dialog).toContainText('Supply and its intersections will be deleted.');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Actions for Supply' })).toBeFocused();
  });

  test('the cube pickers open in a dialog and Escape returns focus to Add intersections', async ({
    page,
  }) => {
    await open(page, 'cube');
    const add = page.getByRole('button', { name: 'Add intersections' });
    await add.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Add intersections' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('group', { name: 'Product' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
  });

  test('the danger zone confirmation returns focus to its button', async ({ page }) => {
    await open(page, 'cube');
    const remove = page.getByRole('button', { name: 'Delete cube' });
    await remove.click();
    const dialog = page.getByRole('alertdialog', { name: 'Delete cube Demand?' });
    await expect(dialog).toContainText('Demand and 5 intersections will be deleted.');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(remove).toBeFocused();
  });

  test('a calendar type change is confirmed before it is saved', async ({ page }) => {
    await open(page, 'time');
    await page.getByLabel('Calendar type').selectOption('fiscal_445');
    await page.getByRole('button', { name: 'Save configuration' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Change the calendar type?' });
    await expect(dialog).toContainText('Fiscal 4-4-5');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });
});

test.describe('accessibility', () => {
  for (const name of Object.keys(PAGES)) {
    const spec = PAGES[name] as PageSpec;
    test.describe(`the ${name} page`, () => {
      test.use(spec.scenario === undefined ? {} : { scenario: spec.scenario });

      test('has no serious or critical violations', async ({ page }) => {
        await open(page, name);
        expect(await blockingViolations(page)).toEqual([]);
      });
    });
  }

  test('the Add intersections dialog has no serious or critical violations', async ({ page }) => {
    await open(page, 'cube');
    await page.getByRole('button', { name: 'Add intersections' }).click();
    await expect(page.getByRole('dialog', { name: 'Add intersections' })).toBeVisible();
    expect(await blockingViolations(page, ['aria-hidden-focus'])).toEqual([]);
  });
});

// The sign-in, error and waking-up pages run on their own scenarios.
const SCREENSHOTS = Object.keys(PAGES);

for (const name of SCREENSHOTS) {
  const spec = PAGES[name] as PageSpec;
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const width of [1280, 1024] as const) {
      test.describe(`${name} at ${width}px in ${colorScheme} mode`, () => {
        test.use({
          colorScheme,
          viewport: { width, height: 800 },
          ...(spec.scenario === undefined ? {} : { scenario: spec.scenario }),
        });

        test('looks as designed', async ({ page }) => {
          await open(page, name);
          await page.evaluate(() => document.fonts.ready);
          await page.mouse.move(width - 20, 790);
          await page.waitForTimeout(300);
          await expect(page).toHaveScreenshot(`general-${name}-${width}-${colorScheme}.png`, {
            fullPage: true,
          });
        });
      });
    }
  }
}
