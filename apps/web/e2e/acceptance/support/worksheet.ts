import type { Locator, Page } from '@playwright/test';
import { expect } from './acceptance';
import type { FixtureMember, SeededFixture } from './fixture';

/** The worksheet the seed creates over the demand cube. */
export const SEEDED_WORKSHEET = 'Demand review';

export function grid(page: Page): Locator {
  return page.getByRole('grid', { name: 'Worksheet' });
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * One value cell, found by its accessible name: `<measure> for <values>, <period>: <value>,
 * [overridden, held, locked,] editable|read-only`. `values` are the labels of the row's path, top first (tech spec §10.7).
 */
export function cell(
  page: Page,
  measure: string,
  members: readonly string[],
  period: string,
): Locator {
  const pattern = `^${escape(measure)} for ${members.map(escape).join(', ')}, ${escape(period)}: `;
  return grid(page).getByRole('gridcell', { name: new RegExp(pattern) });
}

/**
 * How many viewport-sized steps {@link reveal} takes before it gives up: enough to scroll the
 * grid's whole height of a fixture with tens of thousands of rows, a step at a time.
 */
const MAX_REVEAL_STEPS = 4_000;

/** How many steps in a row may leave the grid where it was before {@link reveal} gives up. */
const MAX_STALLED_STEPS = 20;

/**
 * Scrolls the grid from the top until a row the virtualiser has not drawn yet is in the DOM,
 * then brings it into view. The grid draws only the rows near its viewport, so a locator for a
 * row further down matches nothing until the grid has scrolled there. A row can also be drawn
 * and then dropped again (values arriving re-lay the rows), so a match that goes away is looked
 * for again rather than waited on.
 */
export async function reveal(target: Locator): Promise<Locator> {
  const page = target.page();
  const scroller = page.getByRole('grid', { name: 'Worksheet' });
  await scroller.evaluate((element) => element.scrollTo({ top: 0 }));
  // Steps in a row that did not move the grid: while rows are still being laid out it may not
  // scroll yet, so the end of the grid counts only once it has stood still a few times.
  let stalled = 0;
  // The grid may still be settling from an earlier scroll (a search scrolls it to its result)
  // and leave the row above the point the first pass reached, so the second pass starts again
  // from the top.
  let pass = 1;
  for (let step = 0; step < MAX_REVEAL_STEPS; step += 1) {
    if ((await target.count()) > 0) {
      try {
        await target.first().scrollIntoViewIfNeeded({ timeout: 2_000 });
        return target.first();
      } catch {
        // Dropped while scrolling to it: look again from where the grid is now.
        continue;
      }
    }
    // One round trip per step: scroll, then let the virtualiser draw the rows it scrolled to.
    const moved = await scroller.evaluate(async (element) => {
      const before = element.scrollTop;
      element.scrollBy({ top: element.clientHeight * 0.75 });
      await new Promise((done) => requestAnimationFrame(done));
      return element.scrollTop > before;
    });
    stalled = moved ? 0 : stalled + 1;
    if (stalled >= MAX_STALLED_STEPS && (await target.count()) === 0) {
      if (pass >= 2) break;
      pass += 1;
      stalled = 0;
      await scroller.evaluate((element) => element.scrollTo({ top: 0 }));
      continue;
    }
    if (!moved) await page.waitForTimeout(100);
  }
  throw new Error(`The grid has no row matching ${target.toString()}`);
}

/** The number a value cell shows, read from its accessible name; `null` for an empty cell. */
export async function valueOf(target: Locator): Promise<number | null> {
  await expect(target).toBeVisible();
  // A cell names its value once the values have arrived.
  await expect(target).toHaveAccessibleName(
    /: (?:-?\$?[\d,.]+|—)(?:, (?:overridden|partly overridden|held|partly held|locked))*, (?:editable|read-only)/,
  );
  const name = (await target.getAttribute('aria-label')) ?? '';
  const match =
    /: (-?\$?[\d,.]+|—)(?:, (?:overridden|partly overridden|held|partly held|locked))*, (?:editable|read-only)/.exec(
      name,
    );
  if (match === null) throw new Error(`Not a value cell: "${name}"`);
  const text = match[1] ?? '';
  if (text === '—') return null;
  const value = Number(text.replace(/[$,]/g, ''));
  if (Number.isNaN(value)) throw new Error(`Not a number in "${name}"`);
  return value;
}

/** Waits until a value cell shows `expected`, as the grid formats it (no decimals). */
export async function expectValue(target: Locator, expected: number): Promise<void> {
  await expect(target).toHaveAccessibleName(
    new RegExp(`: ${escape(Math.round(expected).toLocaleString('en-US'))}, `),
  );
}

/** Opens a worksheet from the list, as a planner does, and waits for its first values. */
export async function openWorksheet(page: Page, name: string): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name, exact: true }).click();
  await expect(grid(page)).toBeVisible();
  await expect(grid(page).getByRole('gridcell').first()).toBeVisible();
}

/**
 * The labels of a group row's path: the row of a member of the seeded tree is grouped by the
 * attribute of each level above it (the seed converts the levels to attributes, tech spec §4.6),
 * so its path is its ancestors' names, then its own.
 */
export function pathOf(fixture: SeededFixture, dimension: string, member: FixtureMember): string[] {
  return [...fixture.ancestors(dimension, member.code), member].map((step) => step.name);
}

/**
 * Chooses a depth in the toolbar: `Row` (`All`, then a row attribute) or `Time` (a calendar
 * level).
 */
export async function setDepth(page: Page, axis: 'Row' | 'Time', level: string): Promise<void> {
  const picker = page.getByRole('combobox', { name: `${axis} depth` });
  await picker.click();
  await page.getByRole('option', { name: level, exact: true }).click();
  await expect(picker).toHaveText(level);
}

/**
 * The seeded worksheet by year, at its default row depth: one group row per category, each over
 * all the locations of its products.
 */
export async function openProductByYear(page: Page): Promise<void> {
  await openWorksheet(page, SEEDED_WORKSHEET);
  await setDepth(page, 'Row', 'Category');
  await setDepth(page, 'Time', 'Year');
}

/** The period headers, in order, as their names read (`2025`, `Q1 2025`, `Jan 2025`, …). */
export async function periodHeaders(page: Page): Promise<string[]> {
  const names = await grid(page)
    .getByRole('columnheader')
    .evaluateAll((headers) => headers.map((header) => header.getAttribute('aria-label') ?? ''));
  return names
    .map((name) => name.replace(/(?:, (?:expanded|collapsed))?(?:, closed period)?$/, ''))
    .filter((name) => name !== '' && name !== 'Rows');
}

/**
 * Sums the values of cells, scrolling to each; an empty cell counts as zero, as a sum rule
 * does.
 */
export async function sumOf(targets: readonly Locator[]): Promise<number> {
  let total = 0;
  for (const target of targets) total += (await valueOf(await reveal(target))) ?? 0;
  return total;
}

/**
 * Asserts that the values shown for the children add up to the parent's, allowing for each
 * shown value having been rounded to a whole number.
 */
export function expectReconciled(children: number, parent: number, count: number): void {
  expect(
    Math.abs(children - parent),
    `children sum to ${String(children)}, parent shows ${String(parent)}`,
  ).toBeLessThanOrEqual(Math.ceil(count / 2));
}
