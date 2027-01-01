import type { Locator, Page } from '@playwright/test';
import { FAKE_LEAF_COUNT, FAKE_REJECTED_VALUE } from './support/fake_backend';
import { expect, openShell, setSidebarCookie, test } from './support/test';

const GRID = '/worksheets/30';

function grid(page: Page): Locator {
  return page.getByRole('grid', { name: 'Worksheet' });
}

/** The first editable value cell: a leaf of the first measure row at the first period. */
async function openGrid(page: Page): Promise<Locator> {
  await setSidebarCookie(page, false);
  await openShell(page, GRID);
  await expect(grid(page)).toBeVisible();
  const cell = page.getByRole('gridcell', { name: /: [\d,]+, editable$/ }).first();
  await expect(cell).toBeVisible();
  return cell;
}

test.describe('worksheet cell editing', () => {
  test('edits a cell from the keyboard and spreads an aggregate after a confirmation', async ({
    page,
    backend,
  }) => {
    await openGrid(page);
    // A collapsed category shows its own measure row: every cell in it aggregates its items.
    await page.getByRole('button', { name: 'Collapse Category 1' }).click();
    const cell = page.getByRole('gridcell', {
      name: /^Units for Category 1, Q1 2024: [\d,]+, editable$/,
    });
    await expect(cell).toBeVisible();
    await cell.click();
    await expect(cell).toBeFocused();
    await page.keyboard.press('Enter');
    const input = page.getByRole('textbox', { name: /^Edit / });
    await expect(input).toBeFocused();
    await page.keyboard.type('150');
    await page.keyboard.press('Enter');

    // The confirmation says how many leaves the value is spread over.
    const popover = page.getByRole('dialog');
    await expect(popover).toContainText(
      `Spread 150 across ${FAKE_LEAF_COUNT} leaf cells in proportion to current values`,
    );
    expect(backend.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
    await popover.getByRole('button', { name: 'Apply' }).click();
    await expect(popover).toBeHidden();
    await expect.poll(() => backend.requests.filter((r) => r.method === 'PATCH').length).toBe(2);
  });

  test('saves a leaf edit at once, without a confirmation', async ({ page, backend }) => {
    const cell = await openGrid(page);
    await cell.click();
    await page.keyboard.type('77');
    await expect(page.getByRole('textbox', { name: /^Edit / })).toHaveValue('77');
    await page.keyboard.press('Enter');
    await expect.poll(() => backend.requests.filter((r) => r.method === 'PATCH').length).toBe(1);
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(cell).toBeFocused();
  });

  test('rolls a refused edit back and says why, then dismisses the message', async ({ page }) => {
    const cell = await openGrid(page);
    const before = await cell.textContent();
    await cell.click();
    await page.keyboard.press('Enter');
    await page.keyboard.type(String(FAKE_REJECTED_VALUE));
    await page.keyboard.press('Enter');
    const message = page.getByRole('alert');
    await expect(message).toContainText('closed period');
    await expect(cell).toHaveText(before ?? '');
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(message).toBeHidden();
  });

  test('cancels with Escape and shows a message for text that is not a number', async ({
    page,
    backend,
  }) => {
    const cell = await openGrid(page);
    await cell.click();
    await page.keyboard.press('F2');
    await page.keyboard.type('abc');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toContainText('Enter a number');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('textbox')).toBeHidden();
    expect(backend.requests.filter((r) => r.method === 'PATCH')).toHaveLength(0);
    await expect(cell).toBeFocused();
  });

  test('blocks a cell of a closed period up front: lock, tooltip, no editor, no request', async ({
    page,
    backend,
  }) => {
    await openGrid(page);
    const header = page.getByRole('columnheader', { name: /Q3 2024.*, closed period$/ }).first();
    await expect(header).toBeVisible();
    await expect(header.locator('svg.lucide-lock')).toBeVisible();
    const closed = page.getByRole('gridcell', {
      name: /^Units for .*, Q3 2024: [\d,]+, locked, read-only$/,
    });
    const cell = closed.first();
    await expect(cell).toBeVisible();
    await expect(cell).toHaveAttribute('title', 'Closed period');
    await expect(cell.locator('svg.lucide-lock')).toBeVisible();
    await cell.click();
    await expect(cell).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.type('55');
    await expect(page.getByRole('textbox', { name: /^Edit / })).toBeHidden();
    expect(backend.requests.filter((r) => r.method === 'PATCH')).toHaveLength(0);
  });

  test('marks a read-only cell with a lock glyph, not by colour alone', async ({ page }) => {
    await openGrid(page);
    const readOnly = page.getByRole('gridcell', { name: /read-only$/ }).first();
    await expect(readOnly).toBeVisible();
    await expect(readOnly.locator('svg.lucide-lock')).toBeVisible();
  });
});
