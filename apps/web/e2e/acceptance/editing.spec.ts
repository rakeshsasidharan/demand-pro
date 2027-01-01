import type { Page } from '@playwright/test';
import { expect, test } from './support/acceptance';
import { seededFixture, type FixtureMember } from './support/fixture';
import {
  cell,
  expectReconciled,
  expectValue,
  grid,
  openProductByYear,
  pathOf,
  reveal,
  setDepth,
  sumOf,
  valueOf,
} from './support/worksheet';

/**
 * Planning on the real stack: every edit goes through `PATCH /api/cells` to the API on DynamoDB
 * Local, and every check after a reload reads what the server stored. Each test edits members
 * of its own, so they do not depend on one another's edits. Edits land in 2026, after the
 * fixture's closed-through date.
 */

const consensus = (page: Page, path: readonly string[], period: string) =>
  cell(page, 'Consensus', path, period);

function categories(testInfo: Parameters<typeof seededFixture>[0]): FixtureMember[] {
  const level = seededFixture(testInfo).level('PRODUCT', 0);
  if (level.length < 4) throw new Error('The fixture needs four categories');
  return [...level];
}

/** Starts an edit on a focused cell, types a value and confirms it with Enter. */
async function typeInto(page: Page, target: ReturnType<typeof cell>, value: number) {
  await target.click();
  await expect(target).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('textbox', { name: /^Edit / })).toBeFocused();
  await page.keyboard.type(String(value));
  await page.keyboard.press('Enter');
}

test.describe('planning edits', () => {
  test('an aggregate edit spreads after a confirmation and refreshes every roll-up', async ({
    page,
  }, testInfo) => {
    const [category] = categories(testInfo);
    if (category === undefined) throw new Error('unreachable');
    const fixture = seededFixture(testInfo);
    const [family] = fixture.children('PRODUCT', category.code);
    if (family === undefined) throw new Error('The first category has no families');
    const types = fixture.children('PRODUCT', family.code);
    const categoryPath = pathOf(fixture, 'PRODUCT', category);
    const familyPath = pathOf(fixture, 'PRODUCT', family);

    await openProductByYear(page);
    const categoryBefore = (await valueOf(consensus(page, categoryPath, '2026'))) ?? 0;
    await page.getByRole('button', { name: `Expand ${category.name}`, exact: true }).click();
    const familyCell = await reveal(consensus(page, familyPath, '2026'));
    const familyBefore = (await valueOf(familyCell)) ?? 0;
    const target = Math.round(familyBefore) + 25_000;

    await typeInto(page, familyCell, target);
    // The confirmation says how the value is spread over the family's leaf cells.
    const confirmation = page.getByRole('dialog').filter({ hasText: 'Spread' });
    await expect(confirmation).toContainText(
      /Spread [\d,]+ across [\d,]+ leaf cells in proportion to current values/,
    );
    await confirmation.getByRole('button', { name: 'Apply' }).click();
    await expect(confirmation).toBeHidden();
    await expectValue(consensus(page, familyPath, '2026'), target);
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();

    // The parent's roll-up moves by the same amount.
    await page.getByRole('button', { name: `Collapse ${category.name}`, exact: true }).click();
    const categoryAfter = (await valueOf(consensus(page, categoryPath, '2026'))) ?? 0;
    expectReconciled(categoryAfter, categoryBefore + (target - familyBefore), 2);

    // The children were spread so that they add up to the new value.
    await page.getByRole('button', { name: `Expand ${category.name}`, exact: true }).click();
    await (
      await reveal(page.getByRole('button', { name: `Expand ${family.name}`, exact: true }))
    ).click();
    expectReconciled(
      await sumOf(types.map((type) => consensus(page, pathOf(fixture, 'PRODUCT', type), '2026'))),
      target,
      types.length,
    );

    // The server kept it: a fresh load shows the new value.
    await page.reload();
    await expect(grid(page).getByRole('gridcell').first()).toBeVisible();
    await setDepth(page, 'Time', 'Year');
    await setDepth(page, 'Row', 'Family');
    await expectValue(await reveal(consensus(page, familyPath, '2026')), target);
  });

  test('a pasted block is saved in one batch, skipping cells that cannot be edited', async ({
    page,
    context,
  }, testInfo) => {
    const [, category] = categories(testInfo);
    if (category === undefined) throw new Error('unreachable');
    const path = pathOf(seededFixture(testInfo), 'PRODUCT', category);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openProductByYear(page);
    await page.getByRole('button', { name: 'Expand 2026', exact: true }).click();

    // Two rows: Consensus (editable) and, below it, Actual Orders (read-only).
    const anchor = await reveal(consensus(page, path, 'Q1 2026'));
    // Values arrive after the rows: a cell pasted into before its value is in is not yet editable.
    await valueOf(anchor);
    await anchor.click();
    await expect(anchor).toBeFocused();
    await page.evaluate(() => navigator.clipboard.writeText('600000\t610000\n1\t2'));
    await page.keyboard.press('ControlOrMeta+V');
    await expect(page.getByText('2 applied, 2 skipped, 0 rejected')).toBeVisible();
    await expectValue(consensus(page, path, 'Q1 2026'), 600_000);
    await expectValue(consensus(page, path, 'Q2 2026'), 610_000);

    await page.reload();
    await expect(grid(page).getByRole('gridcell').first()).toBeVisible();
    await setDepth(page, 'Time', 'Quarter');
    await setDepth(page, 'Row', 'Category');
    await expectValue(await reveal(consensus(page, path, 'Q1 2026')), 600_000);
    await expectValue(await reveal(consensus(page, path, 'Q2 2026')), 610_000);
  });

  test('a failed save says so and saves on Retry', async ({ page }, testInfo) => {
    const [, , category] = categories(testInfo);
    if (category === undefined) throw new Error('unreachable');
    const path = pathOf(seededFixture(testInfo), 'PRODUCT', category);
    await openProductByYear(page);
    const target = await reveal(consensus(page, path, '2026'));
    const value = Math.round((await valueOf(target)) ?? 0) + 7_000;

    await typeInto(page, target, value);
    const confirmation = page.getByRole('dialog').filter({ hasText: 'Spread' });
    await expect(confirmation).toContainText(/Spread [\d,]+ across/);
    // The network drops the confirmed edit.
    let dropped = 0;
    await page.route('**/api/cells', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      dropped += 1;
      return route.abort('connectionreset');
    });
    await confirmation.getByRole('button', { name: 'Apply' }).click();
    const failure = page.getByRole('dialog').filter({ hasText: 'could not be saved' });
    await expect(failure.getByRole('alert')).toHaveText(
      'The edit could not be saved. Check your connection and retry.',
    );
    expect(dropped).toBeGreaterThan(0);

    // The connection is back: Retry saves the edit.
    await page.unroute('**/api/cells');
    await failure.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expectValue(consensus(page, path, '2026'), value);

    await page.reload();
    await expect(grid(page).getByRole('gridcell').first()).toBeVisible();
    await setDepth(page, 'Time', 'Year');
    await setDepth(page, 'Row', 'Category');
    await expectValue(await reveal(consensus(page, path, '2026')), value);
  });
});
