import { QueryClient } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { App } from './app';
import { ApiClient } from './api/api_client';

export type Handler = (request: { url: string; init: RequestInit }) => Response | Promise<Response>;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function errorResponse(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

export const PLANNER = { email: 'pat@example.test', role: 'planner' } as const;
export const ADMIN = { email: 'ada@example.test', role: 'admin' } as const;

export const WORKSHEET = {
  id: '7',
  name: 'Demand review',
  rowDimensionIds: ['1'],
  slicerDimensionIds: [],
  measureIds: ['2'],
  horizon: { startPeriodId: '3', endPeriodId: '4' },
  defaultView: { rowDepths: { '1': 1 }, timeDepth: 2 },
  hideNonDimensionedMeasures: false,
};

interface ResponseSnapshot {
  body: ArrayBuffer;
  init: ResponseInit;
}

// Statuses whose responses must not carry a body (the Response constructor rejects one).
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

// Fixtures often hold one Response in a module-level constant that every test reuses. Cloning
// that same Response for each request is fragile: once undici has teed its body many times, a
// later clone fails with "Body has already been consumed" and the request looks like a network
// error. Instead, each fixture Response is read exactly once, here, and every request gets a new
// Response built from that snapshot.
const snapshots = new WeakMap<Response, Promise<ResponseSnapshot>>();

function snapshotOf(response: Response): Promise<ResponseSnapshot> {
  let snapshot = snapshots.get(response);
  if (snapshot === undefined) {
    const copy = response.clone();
    snapshot = copy.arrayBuffer().then((body) => ({
      body,
      init: { status: copy.status, statusText: copy.statusText, headers: [...copy.headers] },
    }));
    snapshots.set(response, snapshot);
  }
  return snapshot;
}

/** A fresh copy of a fixture Response, safe to hand out any number of times. */
export async function replay(response: Response): Promise<Response> {
  const { body, init } = await snapshotOf(response);
  const status = init.status ?? 200;
  return new Response(NULL_BODY_STATUSES.has(status) ? null : body.slice(0), init);
}

/** A fetch that answers by `METHOD /path`; anything unlisted fails the test loudly. */
export function createFetch(routes: Record<string, Handler | Response>) {
  const calls: Array<{ key: string; init: RequestInit }> = [];
  const fetchImpl = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const key = `${(init.method ?? 'GET').toUpperCase()} ${url}`;
    calls.push({ key, init });
    const route = routes[key];
    if (route === undefined) {
      return Promise.reject(new Error(`unexpected request: ${key}`));
    }
    if (route instanceof Response) {
      return replay(route);
    }
    return Promise.resolve(route({ url, init }));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

export function renderApp(options: {
  route?: string;
  routes: Record<string, Handler | Response>;
  redirectToLogin?: () => void;
}): RenderResult & { calls: Array<{ key: string; init: RequestInit }> } {
  // The app waits for the backend to be healthy before anything else.
  const { fetchImpl, calls } = createFetch({
    'GET /api/health': json({ status: 'ok' }),
    ...options.routes,
  });
  const client = new ApiClient({
    fetch: fetchImpl,
    ...(options.redirectToLogin === undefined ? {} : { redirectToLogin: options.redirectToLogin }),
  });
  // No retries and no waiting, so failures show immediately.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  const view = render(
    <MemoryRouter initialEntries={[options.route ?? '/']}>
      <App client={client} queryClient={queryClient} />
    </MemoryRouter>,
  );
  return { ...view, calls };
}
