import { expect, test } from './support/test';

test.describe('sign-in page', () => {
  test.use({ scenario: { kind: 'signed_out' } });

  test('shows the Google button and links to the Terms and the Privacy Policy', async ({
    page,
    backend,
  }) => {
    await page.goto('/signed-out');
    await expect(page.getByRole('heading', { name: 'DemandPro' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute(
      'href',
      '/auth/login',
    );
    await expect(page.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    await expect(page.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    // The app shell is not rendered, and nothing is requested from the backend.
    await expect(page.locator('[data-slot="sidebar"]')).toHaveCount(0);
    expect(backend.apiRequests()).toEqual([]);
  });

  test('the legal links lead to the pages', async ({ page }) => {
    await page.goto('/signed-out');
    await page.getByRole('link', { name: 'Terms of Service' }).click();
    await expect(page).toHaveURL('/terms');
    await expect(page.getByRole('heading', { level: 1, name: /Terms of Service/ })).toBeVisible();
  });

  test('a visitor without a session who opens the app is sent to sign in', async ({
    page,
    backend,
  }) => {
    await page.goto('/');
    await expect.poll(() => new URL(page.url()).pathname).toBe('/auth/login');
    expect(backend.apiRequests().map((request) => request.pathname)).toContain('/api/me');
  });
});

test.describe('legal pages', () => {
  for (const [path, title] of [
    ['/terms', /Terms of Service/],
    ['/privacy', /Privacy Policy/],
  ] as const) {
    test.describe(path, () => {
      test.describe('signed out and with every backend call failing', () => {
        test.use({ scenario: { kind: 'backend_down' } });

        test('loads without a session and makes no /api or /auth request', async ({
          page,
          backend,
        }) => {
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
          await expect(page.getByText(/Last updated/)).toBeVisible();
          await expect(page.getByRole('link', { name: 'DemandPro' }).first()).toHaveAttribute(
            'href',
            '/',
          );
          await expect(page.locator('[data-slot="sidebar"]')).toHaveCount(0);
          // Let any late request happen before asserting that there were none.
          await page.waitForLoadState('networkidle');
          expect(backend.apiRequests()).toEqual([]);
        });
      });

      test('is reachable from the other legal page footer', async ({ page }) => {
        await page.goto(path === '/terms' ? '/privacy' : '/terms');
        await page.getByRole('contentinfo').getByRole('link', { name: title }).click();
        await expect(page).toHaveURL(path);
      });
    });
  }

  test('the user menu links to both pages when signed in', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'ada@example.test Admin' }).click();
    await expect(page.getByRole('menuitem', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    await expect(page.getByRole('menuitem', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
  });
});

test.describe('backend down', () => {
  test.use({ scenario: { kind: 'backend_down' } });

  test('the app shows the waking-up screen while the backend is not answering', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Waking up DemandPro…' })).toBeVisible();
    await expect(page.locator('[data-slot="sidebar"]')).toHaveCount(0);
  });
});
