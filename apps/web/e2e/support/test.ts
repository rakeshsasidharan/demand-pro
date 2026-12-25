import { expect as baseExpect, test as base, type Locator, type Page } from '@playwright/test';
import { respond, type Scenario } from './fake_backend';

/** Every request the app sent to the fake backend, in order. */
export interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  /** The JSON body of a request that sent one. */
  readonly body?: unknown;
}

export interface FakeBackend {
  readonly requests: RecordedRequest[];
  /** The requests to `/api` or `/auth`, which the public pages must not make. */
  apiRequests(): RecordedRequest[];
}

interface Fixtures {
  /** Who the fake backend says is signed in. Set per file or describe with `test.use`. */
  scenario: Scenario;
  /** The fake backend, installed before the test body runs. */
  backend: FakeBackend;
}

const isBackendPath = (pathname: string): boolean =>
  pathname.startsWith('/api/') || pathname.startsWith('/auth/');

/**
 * A `test` whose pages talk to the fake backend instead of a server: `/api/*` and `/auth/*`
 * are intercepted with `page.route` (no database, no AWS). Pick the user with
 * `test.use({ scenario: { kind: 'planner' } })`; the default is an admin.
 */
export const test = base.extend<Fixtures>({
  scenario: [{ kind: 'admin' }, { option: true }],
  backend: [
    async ({ page, scenario }, use) => {
      const requests: RecordedRequest[] = [];
      await page.route(
        (url) => isBackendPath(url.pathname),
        async (route) => {
          const url = new URL(route.request().url());
          const posted = route.request().postData();
          const body = posted === null ? undefined : (JSON.parse(posted) as unknown);
          const request = {
            method: route.request().method(),
            pathname: url.pathname,
            ...(body === undefined ? {} : { body }),
          };
          requests.push(request);
          const answer = respond(request, scenario, body);
          if (answer.kind === 'abort') {
            await route.abort('connectionrefused');
            return;
          }
          await route.fulfill({
            status: answer.status,
            contentType: 'application/json',
            body: JSON.stringify(answer.body),
          });
        },
      );
      await use({ requests, apiRequests: () => [...requests] });
    },
    { auto: true },
  ],
});

export const expect = baseExpect;

/** Opens a path and waits until the app shell (sidebar and top bar) is on screen. */
export async function openShell(page: Page, path = '/'): Promise<void> {
  await page.goto(path);
  // Below 768 px the sidebar is off-canvas and not in the page until it is opened.
  await expect(page.getByRole('main')).toBeVisible();
  await expect(trigger(page)).toBeVisible();
}

/** The sidebar trigger in the top bar (the sidebar rail is a second "Toggle sidebar" button). */
export function trigger(page: Page): Locator {
  return page.locator('[data-slot="sidebar-trigger"]');
}

/** The collapsed or expanded state the sidebar reports (`data-state` on the sidebar root). */
export function sidebarState(page: Page) {
  return page.locator('[data-slot="sidebar"][data-state]');
}

/** Sets the persisted sidebar state, as the shell does when it is toggled. */
export async function setSidebarCookie(page: Page, expanded: boolean): Promise<void> {
  await page.context().addCookies([
    {
      name: 'sidebar_state',
      value: expanded ? 'true' : 'false',
      url: 'http://127.0.0.1:4173',
    },
  ]);
}
