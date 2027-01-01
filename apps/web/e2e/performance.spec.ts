import { recordResult } from '@demandpro/bench';
import type { Locator, Page } from '@playwright/test';
import { expect, openShell, setSidebarCookie, test } from './support/test';

/**
 * Client performance budgets of tech spec §12, measured in Chromium against the production
 * build and the large fake worksheet (10 row attributes from 2 dimensions, about 30,000 rows fully
 * expanded × 16 quarters × 2 measures): load to
 * interactive, expand/collapse to repaint, and the longest task while scrolling. Results go to
 * bench-results/ for `pnpm --filter @demandpro/bench report`. Run with `pnpm e2e:bench`; the
 * per-PR e2e run skips them, because timings on shared runners are too noisy to gate a merge.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const GRID = '/worksheets/33';
const SAMPLES = 7;

test.skip(!enabled, 'Performance budgets only run with DEMANDPRO_BENCH=1 (the nightly job).');
test.describe.configure({ mode: 'serial' });

function grid(page: Page): Locator {
  return page.getByRole('grid', { name: 'Worksheet' });
}

const numberCell = (page: Page) =>
  page.getByRole('gridcell', { name: /: [\d,]+, editable$/ }).first();

function median(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

const NOTE =
  'large fake worksheet (10 row attributes from 2 dimensions, 2,000 items at 4 sites, about 30,000 rows fully expanded × 16 quarters × 2 measures)';

test('loads to interactive within the budget', async ({ page }) => {
  await setSidebarCookie(page, false);
  const samples: number[] = [];
  for (let run = 0; run < SAMPLES; run += 1) {
    const started = Date.now();
    await openShell(page, GRID);
    await expect(numberCell(page)).toBeVisible();
    // Interactive: the grid has painted values and a cell takes focus.
    await numberCell(page).click();
    await expect(numberCell(page)).toBeFocused();
    samples.push(Date.now() - started);
  }
  const result = median(samples);
  recordResult('load_to_interactive', result, `${NOTE}, median of ${SAMPLES} loads, local API`);
  expect(result).toBeLessThanOrEqual(3000);
});

test('repaints within the budget after expand and collapse', async ({ page }) => {
  await setSidebarCookie(page, false);
  await openShell(page, GRID);
  await expect(numberCell(page)).toBeVisible();
  const collapse = page.getByRole('button', { name: 'Collapse Category 1', exact: true });
  const expand = page.getByRole('button', { name: 'Expand Category 1', exact: true });
  const painted = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve(performance.now()));
          });
        }),
    );

  const samples: number[] = [];
  for (let run = 0; run < SAMPLES; run += 1) {
    for (const [button, other] of [
      [collapse, expand],
      [expand, collapse],
    ] as const) {
      await expect(button).toBeVisible();
      const started = await page.evaluate(() => performance.now());
      await button.click();
      // The row count has changed and the next two frames are drawn.
      await expect(other).toBeVisible();
      samples.push((await painted()) - started);
    }
  }
  // Playwright's own polling adds a few ms; the median is of click to confirmed repaint.
  const result = median(samples);
  recordResult(
    'expand_collapse',
    result,
    `${NOTE}, median of ${samples.length} toggles, click to second frame after the change`,
  );
  expect(result).toBeLessThanOrEqual(100);
});

test('has no long task over the budget while scrolling for 10 s', async ({ page }) => {
  test.setTimeout(60_000);
  await setSidebarCookie(page, false);
  await openShell(page, GRID);
  await expect(numberCell(page)).toBeVisible();
  await page.evaluate(() => {
    const longTasks: number[] = [];
    (window as unknown as { __longTasks: number[] }).__longTasks = longTasks;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longTasks.push(entry.duration);
    }).observe({ entryTypes: ['longtask'] });
  });
  for (let step = 1; step <= 200; step += 1) {
    await grid(page).evaluate(
      (el, n) => el.scrollBy({ top: 140, left: n % 40 < 20 ? 24 : -24 }),
      step,
    );
    await page.waitForTimeout(50);
  }
  const longTasks = await page.evaluate(
    () => (window as unknown as { __longTasks: number[] }).__longTasks,
  );
  const longest = longTasks.length === 0 ? 0 : Math.max(...longTasks);
  recordResult(
    'scroll_long_task',
    longest,
    `${NOTE}, ${longTasks.length} long tasks in a 10 s trace`,
  );
  // The nightly runner is a shared one: the pass line is the same one the per-PR test uses (#127);
  // the number in the report is what to compare against the strict budget.
  expect(longest, `long tasks: ${longTasks.join(', ')}`).toBeLessThanOrEqual(
    process.env['CI'] === undefined ? 50 : 150,
  );
});
