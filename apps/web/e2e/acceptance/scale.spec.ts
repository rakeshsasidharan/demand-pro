import type { Page } from '@playwright/test';
import { expect, test } from './support/acceptance';
import { seededFixture } from './support/fixture';
import { grid, openProductByYear, reveal, setDepth } from './support/worksheet';

/**
 * PS §13.3 Scenario E on the 50k fixture (nightly): the grid stays responsive over 50,000
 * product combinations because it draws only what is in view. Every scroll position must show
 * values within a budget; the time each one took is attached to the report.
 */

/** How long a scrolled-to position may take to show its values on a CI runner. */
const VALUES_BUDGET_MS = 5_000;
/** The grid draws its viewport and an overscan; far fewer rows than the sheet has. */
const MAX_DRAWN_ROWS = 150;
const MAX_DRAWN_CELLS_PER_ROW = 40;

const loadedCell = (page: Page) =>
  grid(page).getByRole('gridcell', {
    name: /: (?:-?[\d,.]+|—)(?:, (?:overridden|partly overridden|held|partly held|locked))*, (?:editable|read-only)/,
  });

/** Scrolls the grid to a fraction of its size and times how long values take to show. */
async function scrollAndTime(page: Page, top: number, left: number): Promise<number> {
  const started = Date.now();
  await grid(page).evaluate(
    (element, [y, x]) =>
      element.scrollTo({
        top: (element.scrollHeight - element.clientHeight) * (y ?? 0),
        left: (element.scrollWidth - element.clientWidth) * (x ?? 0),
      }),
    [top, left],
  );
  await expect(loadedCell(page).first()).toBeVisible({ timeout: VALUES_BUDGET_MS });
  return Date.now() - started;
}

async function drawnRows(page: Page): Promise<{ rows: number; widest: number }> {
  return grid(page).evaluate((element) => {
    const rows = [...element.querySelectorAll('[role="row"]')];
    const widest = Math.max(
      0,
      ...rows.map((row) => row.querySelectorAll('[role="gridcell"]').length),
    );
    return { rows: rows.length, widest };
  });
}

test('E: 50,000 product combinations stay responsive and are never drawn all at once', async ({
  page,
}, testInfo) => {
  const fixture = seededFixture(testInfo);
  test.skip(fixture.size !== '50k', 'Scenario E runs nightly on the 50k fixture');
  test.slow();
  const combinations = fixture.intersections('DEMAND');
  expect(combinations).toBeGreaterThanOrEqual(50_000);
  await openProductByYear(page);

  // 1–2. Expand several branches down to product names.
  for (const category of fixture.level('PRODUCT', 0).slice(0, 3)) {
    await (
      await reveal(page.getByRole('button', { name: `Expand ${category.name}`, exact: true }))
    ).click();
    const [family] = fixture.children('PRODUCT', category.code);
    if (family === undefined) continue;
    await (
      await reveal(page.getByRole('button', { name: `Expand ${family.name}`, exact: true }))
    ).click();
    const [type] = fixture.children('PRODUCT', family.code);
    if (type === undefined) continue;
    await (
      await reveal(page.getByRole('button', { name: `Expand ${type.name}`, exact: true }))
    ).click();
    const [product] = fixture.children('PRODUCT', type.code);
    if (product !== undefined) {
      await expect(
        await reveal(grid(page).getByRole('rowheader', { name: new RegExp(`^${product.name}, `) })),
      ).toBeVisible();
    }
  }

  // 3. Weekly columns across the horizon, then rows down to the site of every product: each of
  // the 50,000 combinations gets its own measure rows.
  await setDepth(page, 'Time', 'Week');
  await setDepth(page, 'Row', 'Site');
  await expect
    .poll(async () => Number(await grid(page).getAttribute('aria-rowcount')))
    .toBeGreaterThan(combinations);
  const colCount = Number(await grid(page).getAttribute('aria-colcount'));
  expect(colCount).toBeGreaterThan(100);

  // 4–5. Scroll down and across; values arrive within budget and the DOM stays small.
  const timings: number[] = [];
  for (const [top, left] of [
    [0.25, 0],
    [0.5, 0.5],
    [0.75, 1],
    [1, 0.25],
    [0, 0],
  ] as const) {
    timings.push(await scrollAndTime(page, top, left));
    const drawn = await drawnRows(page);
    expect(drawn.rows).toBeLessThan(MAX_DRAWN_ROWS);
    expect(drawn.widest).toBeLessThan(MAX_DRAWN_CELLS_PER_ROW);
  }
  testInfo.annotations.push({
    type: 'scroll-to-values-ms',
    description: timings.join(', '),
  });
});
