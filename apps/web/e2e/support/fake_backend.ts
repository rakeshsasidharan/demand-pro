import { ADMIN, PLANNER, WORKSHEET } from '../../src/test_fixtures';

/** What the browser tests pretend the signed-in user is, and whether the backend answers. */
export type Scenario =
  | { readonly kind: 'admin' }
  | { readonly kind: 'planner' }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'backend_down' };

export interface FakeRequest {
  readonly method: string;
  readonly pathname: string;
}

/** A canned answer, or `abort` to behave like a backend that does not answer at all. */
export type FakeResponse =
  | { readonly kind: 'json'; readonly status: number; readonly body: unknown }
  | { readonly kind: 'abort' };

/** The environment name the sidebar badge shows for anything but prod. */
export const FAKE_ENVIRONMENT = 'dev';

export const SECOND_WORKSHEET = {
  ...WORKSHEET,
  id: '8',
  name: 'Weekly supply plan',
};

const UNAUTHENTICATED = {
  error: { code: 'unauthenticated', message: 'Sign in to continue' },
};

function ok(body: unknown): FakeResponse {
  return { kind: 'json', status: 200, body };
}

/**
 * The fake backend of the browser tests: no database, no AWS. Answers the calls the app shell
 * and the worksheet list make. Anything else fails loudly with a 501, so a test that starts
 * needing another endpoint says so instead of silently getting an empty page.
 */
export function respond(request: FakeRequest, scenario: Scenario): FakeResponse {
  if (scenario.kind === 'backend_down') {
    return { kind: 'abort' };
  }
  const { method, pathname } = request;
  if (method === 'GET' && pathname === '/api/health') {
    return ok({ status: 'ok', environment: FAKE_ENVIRONMENT });
  }
  if (pathname === '/api/me' || pathname === '/auth/refresh') {
    switch (scenario.kind) {
      case 'admin':
        return pathname === '/api/me' ? ok(ADMIN) : ok({});
      case 'planner':
        return pathname === '/api/me' ? ok(PLANNER) : ok({});
      case 'signed_out':
        return { kind: 'json', status: 401, body: UNAUTHENTICATED };
    }
  }
  if (scenario.kind === 'signed_out') {
    return { kind: 'json', status: 401, body: UNAUTHENTICATED };
  }
  if (method === 'GET' && pathname === '/api/worksheets') {
    return ok([WORKSHEET, SECOND_WORKSHEET]);
  }
  if (method === 'GET' && pathname === '/api/worksheets/7') {
    return ok(WORKSHEET);
  }
  if (method === 'GET' && pathname === '/api/worksheets/8') {
    return ok(SECOND_WORKSHEET);
  }
  if (method === 'POST' && pathname === '/auth/logout') {
    return ok({});
  }
  return {
    kind: 'json',
    status: 501,
    body: {
      error: {
        code: 'not_faked',
        message: `The browser tests' fake backend does not answer ${method} ${pathname}`,
      },
    },
  };
}
