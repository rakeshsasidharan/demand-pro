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
      return Promise.resolve(route.clone());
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
