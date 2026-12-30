import { expect as baseExpect, test as base, type Page } from '@playwright/test';

/**
 * A `test` for the acceptance suite: every page is signed in as the API's dev user (an admin)
 * through the real `/auth/login`, which in dev mode starts a session at once, so the tests go
 * through the same cookies and session checks as a user does. Nothing is faked: `/api` reaches
 * the API on DynamoDB Local through the preview server's proxy. The sidebar starts collapsed so
 * the worksheet has the width of the window.
 */
export const test = base.extend<{ signedIn: Page }>({
  signedIn: [
    async ({ page, baseURL }, use) => {
      if (baseURL === undefined) throw new Error('The acceptance config must set baseURL');
      await page.context().addCookies([{ name: 'sidebar_state', value: 'false', url: baseURL }]);
      const response = await page.goto('/auth/login');
      baseExpect(response?.ok(), 'the dev sign-in answered').toBe(true);
      await baseExpect(page.getByRole('main')).toBeVisible();
      await use(page);
    },
    { auto: true },
  ],
});

export const expect = baseExpect;
