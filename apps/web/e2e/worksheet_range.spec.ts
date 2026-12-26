import type { Locator, Page } from '@playwright/test';
import { FAKE_REJECTED_VALUE } from './support/fake_backend';
import { expect, openShell, setSidebarCookie, test } from './support/test';

const GRID = '/worksheets/30';

function grid(page: Page): Locator {
  return page.getByRole('grid', { name: 'Worksheet' });
}

async function openGrid(page: Page): Promise<Locator> {
  await setSidebarCookie(page, false);
  await openShell(page, GRID);
  await expect(grid(page)).toBeVisible();
  const cell = page.getByRole('gridcell', { name: /: [\d,]+, editable$/ }).first();
  await expect(cell).toBeVisible();
  return cell;
}

test.describe('worksheet range selection, copy and paste', () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  });

  test('selects a range with Shift+arrows, shows its sum and copies it as tab-separated text', async ({
    page,
  }) => {
    const cell = await openGrid(page);
    await cell.click();
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await expect(page.getByTestId('worksheet-status-bar')).toContainText(/Σ [\d,.]+·count 3/);
    await page.keyboard.press('ControlOrMeta+C');
    const text = await page.evaluate(() => navigator.clipboard.readText());
    expect(text.split('\n')).toHaveLength(1);
    expect(text.split('\t')).toHaveLength(3);
    for (const part of text.split('\t')) {
      expect(part).toMatch(/^-?\d+(\.\d+)?$/);
    }
  });

  test('pastes a block as one ordered batch and reports what was applied', async ({
    page,
    backend,
  }) => {
    const cell = await openGrid(page);
    await cell.click();
    await page.evaluate(() => navigator.clipboard.writeText('11\t12\n21\t22'));
    await page.keyboard.press('ControlOrMeta+V');
    await expect(page.getByText(/^\d+ applied, \d+ skipped, 0 rejected$/)).toBeVisible();
    await expect.poll(() => backend.requests.filter((r) => r.method === 'PATCH').length).toBe(1);
    const patch = backend.requests.find((r) => r.method === 'PATCH');
    const edits = (patch?.body as { edits: { value: number; periodId: string }[] }).edits;
    // The row below may be read-only; whatever is sent keeps the order of the pasted text.
    expect(edits.length).toBeGreaterThanOrEqual(2);
    const values = edits.map((edit) => edit.value);
    expect(values).toEqual([11, 12, 21, 22].filter((value) => values.includes(value)));
    expect(edits[0]?.periodId).not.toBe(edits[1]?.periodId);
  });

  test('counts a refused value as rejected', async ({ page }) => {
    const cell = await openGrid(page);
    await cell.click();
    await page.evaluate(
      (value) => navigator.clipboard.writeText(`5\t${value}`),
      FAKE_REJECTED_VALUE,
    );
    await page.keyboard.press('ControlOrMeta+V');
    await expect(page.getByText(/^1 applied, 0 skipped, 1 rejected$/)).toBeVisible();
  });
});
