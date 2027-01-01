import type { Locator, Page } from '@playwright/test';
import { expect, openShell, setSidebarCookie, sidebarState, test, trigger } from './support/test';

const CONTAINER = (page: Page) => page.locator('[data-slot="sidebar-container"]');

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (found === null) {
    throw new Error('the element has no bounding box: it is not rendered');
  }
  return found;
}

/** The icon rail is 3 rem (48 px) wide once the width transition has finished. */
async function expectCollapsedRail(page: Page): Promise<void> {
  await expect(sidebarState(page)).toHaveAttribute('data-state', 'collapsed');
  await expect.poll(async () => (await box(CONTAINER(page))).width).toBe(48);
}

/** The element lies beyond the right edge of the menu button that contains it, which clips it. */
async function expectClipped(label: Locator): Promise<void> {
  const button = label.locator('xpath=ancestor::*[@data-sidebar="menu-button"][1]');
  const buttonBox = await box(button);
  const labelBox = await box(label);
  expect(labelBox.x).toBeGreaterThanOrEqual(buttonBox.x + buttonBox.width - 0.5);
}

/** The tile is fully inside the rail and centred in it (#112 clipped it off to one side). */
async function expectCentredInRail(page: Page, tile: Locator): Promise<void> {
  const rail = await box(CONTAINER(page));
  const found = await box(tile);
  expect(found.x).toBeGreaterThanOrEqual(rail.x);
  expect(found.x + found.width).toBeLessThanOrEqual(rail.x + rail.width);
  const railCentre = rail.x + (rail.width - 1) / 2; // the rail has a 1 px right border
  expect(Math.abs(found.x + found.width / 2 - railCentre)).toBeLessThanOrEqual(1.5);
  expect(found.width).toBeGreaterThanOrEqual(30);
}

test.describe('sidebar', () => {
  test('expanded: logo, labels and the dev environment badge are shown', async ({ page }) => {
    await openShell(page);
    await expect(sidebarState(page)).toHaveAttribute('data-state', 'expanded');
    await expect(page.getByTestId('sidebar-logo')).toBeVisible();
    await expect(page.getByTestId('environment-badge')).toHaveText('dev');
    // Admins also see a Worksheets item in the Admin group, so look in Planning only.
    const planning = page.getByRole('list', { name: 'Planning' });
    await expect(planning.getByRole('link', { name: 'Worksheets', exact: true })).toBeVisible();
    await expect(planning.getByRole('link', { name: 'All worksheets' })).toBeVisible();
    await expect(page.getByTestId('user-avatar')).toHaveText('A');
    expect((await box(CONTAINER(page))).width).toBe(256);
  });

  test('collapsed with the trigger: the logo tile and the avatar fit the icon rail and the labels hide', async ({
    page,
  }) => {
    await openShell(page);
    await trigger(page).click();
    await expectCollapsedRail(page);
    await expectCentredInRail(page, page.getByTestId('sidebar-logo'));
    await expectCentredInRail(page, page.getByTestId('user-avatar'));

    // The text labels sit outside the 32 px buttons, which clip them: nothing shows in the rail.
    await expectClipped(page.getByText('DemandPro', { exact: true }));
    await expectClipped(page.getByText('ada@example.test', { exact: true }));
    await expectClipped(page.getByTestId('environment-badge'));
    await expect(
      page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Dimensions' }),
    ).toBeVisible();
    for (const label of ['Dimensions', 'Time', 'Cubes', 'Measures']) {
      const link = page
        .getByRole('navigation', { name: 'Primary' })
        .getByRole('link', { name: label });
      const found = await box(link);
      const rail = await box(CONTAINER(page));
      expect(found.x + found.width).toBeLessThanOrEqual(rail.x + rail.width);
    }
  });

  test('Ctrl+B toggles the sidebar', async ({ page }) => {
    await openShell(page);
    await page.keyboard.press('Control+b');
    await expectCollapsedRail(page);
    await page.keyboard.press('Control+b');
    await expect(sidebarState(page)).toHaveAttribute('data-state', 'expanded');
    await expect.poll(async () => (await box(CONTAINER(page))).width).toBe(256);
  });

  test('shows a tooltip with the label on hover and on keyboard focus in the icon rail', async ({
    page,
  }) => {
    await setSidebarCookie(page, false);
    await openShell(page);
    await expectCollapsedRail(page);
    const link = page.getByRole('navigation', { name: 'Primary' }).getByRole('link', {
      name: 'Dimensions',
    });
    await link.hover();
    await expect(page.getByRole('tooltip', { name: 'Dimensions' })).toBeVisible();

    await page.mouse.move(700, 500, { steps: 12 });
    await expect(page.getByRole('tooltip')).toBeHidden();
    // Reach Dimensions by keyboard from the brand link just before it, so its
    // tooltip opens once. Focusing it, leaving and coming back flips the same
    // tooltip open, closed and open within its exit animation (#237).
    await page.getByRole('link', { name: /^DemandPro/ }).focus();
    await expect(page.getByRole('tooltip', { name: 'DemandPro' })).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await expect(page.getByRole('tooltip', { name: 'Dimensions' })).toBeVisible();

    await page.getByTestId('user-avatar').hover();
    await expect(page.getByRole('tooltip', { name: /ada@example\.test \(Admin\)/ })).toBeVisible();
  });

  test('the collapsed state survives a reload through the sidebar_state cookie', async ({
    page,
  }) => {
    await openShell(page);
    await trigger(page).click();
    await expectCollapsedRail(page);
    const cookies = await page.context().cookies();
    expect(cookies.find((cookie) => cookie.name === 'sidebar_state')?.value).toBe('false');
    await page.reload();
    await expectCollapsedRail(page);
    await trigger(page).click();
    await expect(sidebarState(page)).toHaveAttribute('data-state', 'expanded');
    await page.reload();
    await expect(sidebarState(page)).toHaveAttribute('data-state', 'expanded');
  });
});

test.describe('admin group', () => {
  test('is shown to an admin above Planning, in the order of the UI spec', async ({ page }) => {
    await openShell(page);
    const admin = page.getByRole('list', { name: 'Admin' });
    await expect(admin.getByRole('link')).toHaveText([
      'Dimensions',
      'Time',
      'Cubes',
      'Measures',
      'Reason codes',
    ]);
    const planning = page.getByRole('list', { name: 'Planning' });
    await expect(planning.getByRole('link')).toHaveText([
      'Worksheets',
      'All worksheets',
      'Manage worksheets',
      'Scenarios',
    ]);
    const adminTop = (await admin.boundingBox())?.y ?? Number.NaN;
    const planningTop = (await planning.boundingBox())?.y ?? Number.NaN;
    expect(adminTop).toBeLessThan(planningTop);
  });

  test('opens the scenarios page from the sidebar', async ({ page }) => {
    await openShell(page);
    await page
      .getByRole('list', { name: 'Planning' })
      .getByRole('link', { name: 'Scenarios' })
      .click();
    await expect(page).toHaveURL(/\/admin\/scenarios$/);
    await expect(page.getByRole('heading', { name: 'Scenarios', level: 1 })).toBeVisible();
  });

  test.describe('as a planner', () => {
    test.use({ scenario: { kind: 'planner' } });

    test('is hidden, and an admin route says administrator access is required', async ({
      page,
    }) => {
      await openShell(page);
      await expect(page.getByRole('list', { name: 'Admin' })).toHaveCount(0);
      await expect(page.getByText('Admin', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('list', { name: 'Planning' }).getByRole('link')).toHaveText([
        'Worksheets',
        'All worksheets',
      ]);
      await page.goto('/admin/cubes');
      await expect(
        page.getByRole('heading', { name: 'Administrator access required' }),
      ).toBeVisible();
      await page.getByRole('link', { name: 'Back to worksheets' }).click();
      await expect(page).toHaveURL('/');
    });
  });
});

test.describe('breadcrumb', () => {
  test('names the worksheet on a worksheet route', async ({ page }) => {
    await openShell(page, '/worksheets/7');
    const crumbs = page.getByRole('navigation', { name: 'breadcrumb' });
    await expect(crumbs.getByRole('link', { name: 'Worksheets' })).toHaveAttribute('href', '/');
    // The registry marks the current page as a disabled link with no href, so it cannot be followed.
    const current = crumbs.getByRole('link', { name: 'Demand review' });
    await expect(current).toHaveAttribute('aria-current', 'page');
    await expect(current).toHaveAttribute('aria-disabled', 'true');
    await expect(current).not.toHaveAttribute('href');
  });

  test('shows section and page on an admin route', async ({ page }) => {
    await openShell(page, '/admin/time');
    const crumbs = page.getByRole('navigation', { name: 'breadcrumb' });
    await expect(crumbs.getByRole('link', { name: 'Admin' })).toHaveAttribute('href', '/admin');
    await expect(crumbs.getByText('Time')).toHaveAttribute('aria-current', 'page');
  });

  test('the worksheet list is the home page and lists the worksheets', async ({ page }) => {
    await openShell(page);
    await expect(page.getByRole('heading', { name: 'Worksheets', level: 1 })).toBeVisible();
    // The main landmark also holds the top bar, so read the links of the list itself.
    await expect(
      page.getByRole('main').getByRole('list', { name: 'Worksheets' }).getByRole('link'),
    ).toHaveText(['Demand review', 'Weekly supply plan']);
  });
});

test.describe('below 768 px', () => {
  test.use({ viewport: { width: 600, height: 800 } });

  test('the sidebar is off-canvas, opens as a sheet and closes when navigating', async ({
    page,
  }) => {
    await openShell(page);
    await expect(page.locator('[data-slot="sidebar-container"]')).toBeHidden();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await trigger(page).click();
    const sheet = page.getByRole('dialog', { name: 'Sidebar' });
    await expect(sheet).toBeVisible();
    expect((await box(sheet)).width).toBe(288);
    await sheet.getByRole('link', { name: 'Dimensions' }).click();
    await expect(sheet).toBeHidden();
    await expect(page).toHaveURL('/admin/dimensions');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('the page does not scroll sideways', async ({ page }) => {
    await openShell(page);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
