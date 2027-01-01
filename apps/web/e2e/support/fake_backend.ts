import { ADMIN, PLANNER, WORKSHEET } from '../../src/test_fixtures';
import {
  LARGE_INTERSECTIONS,
  LARGE_MEMBERS,
  LARGE_MODEL,
  LARGE_WORKSHEET,
  TEN_ATTRIBUTE_WORKSHEET,
  WIDE_INTERSECTIONS,
  REGIONAL_INTERSECTIONS,
  THREE_DIMENSION_WORKSHEET,
  TWO_DIMENSION_WORKSHEET,
  answerLargeCells,
} from './large_worksheet';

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

interface FakeEditRequest {
  readonly dryRun?: boolean;
  readonly edits: ReadonlyArray<{ readonly value: number | null }>;
}

/** The leaves an edit of an aggregate cell reaches in the fake backend's answers. */
export const FAKE_LEAF_COUNT = 26;
/** The value the fake backend refuses, as a closed period. */
export const FAKE_REJECTED_VALUE = 13;

/** Accepts every edit but those of {@link FAKE_REJECTED_VALUE}; nothing is stored. */
function answerEdit(request: FakeEditRequest) {
  const refused = (index: number): boolean => request.edits[index]?.value === FAKE_REJECTED_VALUE;
  return {
    versions: { model: 1, scenario: request.dryRun === true ? 1 : 2 },
    applied: request.edits.flatMap((edit, index) =>
      refused(index)
        ? []
        : [
            {
              index,
              method: 'proportional',
              leafCount: FAKE_LEAF_COUNT,
              heldCount: 0,
              resultingValue: edit.value,
            },
          ],
    ),
    rejected: request.edits.flatMap((_, index) =>
      refused(index) ? [{ index, reason: 'locked_in_scope', message: 'closed period' }] : [],
    ),
  };
}

/**
 * The fake backend of the browser tests: no database, no AWS. Answers the calls the app shell
 * and the worksheet list make. Anything else fails loudly with a 501, so a test that starts
 * needing another endpoint says so instead of silently getting an empty page.
 */
export function respond(request: FakeRequest, scenario: Scenario, body?: unknown): FakeResponse {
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
  if (method === 'GET' && pathname === '/api/worksheets/30') {
    return ok(LARGE_WORKSHEET);
  }
  if (method === 'GET' && pathname === '/api/worksheets/33') {
    return ok(TEN_ATTRIBUTE_WORKSHEET);
  }
  if (method === 'GET' && pathname === '/api/worksheets/31') {
    return ok(TWO_DIMENSION_WORKSHEET);
  }
  if (method === 'GET' && pathname === '/api/worksheets/32') {
    return ok(THREE_DIMENSION_WORKSHEET);
  }
  if (method === 'GET' && pathname === '/api/model') {
    return ok(LARGE_MODEL);
  }
  const members = /^\/api\/dimensions\/([^/]+)\/members$/.exec(pathname);
  if (method === 'GET' && members?.[1] !== undefined && members[1] in LARGE_MEMBERS) {
    return ok(LARGE_MEMBERS[members[1]]);
  }
  if (method === 'GET' && pathname === '/api/cubes/demand/intersections') {
    return ok(LARGE_INTERSECTIONS);
  }
  if (method === 'GET' && pathname === '/api/cubes/wide/intersections') {
    return ok(WIDE_INTERSECTIONS);
  }
  if (method === 'GET' && pathname === '/api/cubes/regional/intersections') {
    return ok(REGIONAL_INTERSECTIONS);
  }
  if (method === 'POST' && pathname === '/api/cells/query') {
    return ok(answerLargeCells(body as Parameters<typeof answerLargeCells>[0]));
  }
  if (method === 'PATCH' && pathname === '/api/cells') {
    return ok(answerEdit(body as FakeEditRequest));
  }
  if (method === 'GET' && pathname === '/api/versions') {
    return ok({ model: 1, scenario: 1 });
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
