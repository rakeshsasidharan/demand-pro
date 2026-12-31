import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  INTERSECTIONS,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_ID,
  TIME_MEMBERS,
  TREE_MODEL,
  WORKSHEET_FIXTURE,
  answerCells,
} from './worksheet/api_fixtures';
import { ADMIN, errorResponse, json, PLANNER, renderApp, WORKSHEET } from './test_utils';

// jsdom has no layout, so the grid's virtualizer would see a zero-sized scroll area.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 280,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  });
});

const WORKSHEET_ROUTES = {
  'GET /api/worksheets/21': json(WORKSHEET_FIXTURE),
  'GET /api/model': json(MODEL),
  [`GET /api/dimensions/${PRODUCT_ID}/members`]: json(PRODUCT_MEMBERS),
  [`GET /api/dimensions/${TIME_ID}/members`]: json(TIME_MEMBERS),
  'GET /api/cubes/cube-demand/intersections': json(INTERSECTIONS),
  'POST /api/cells/query': async ({ init }: { init: RequestInit }) =>
    json(answerCells(JSON.parse(String(init.body)))),
};

const SESSION = (user: typeof ADMIN | typeof PLANNER) => ({ 'GET /api/me': json(user) });

describe('routing', () => {
  it('renders the shell with a labelled main landmark and the worksheet list', async () => {
    renderApp({
      routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([WORKSHEET]) },
    });
    expect(await screen.findByRole('link', { name: 'Demand review' })).toHaveAttribute(
      'href',
      '/worksheets/7',
    );
    expect(screen.getByRole('link', { name: 'DemandPro' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('main', { name: 'Demand planning workspace' })).toBeInTheDocument();
    expect(screen.getByText('pat@example.test')).toBeInTheDocument();
  });

  it('says so when there are no worksheets', async () => {
    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) } });
    expect(await screen.findByText('No worksheets yet')).toBeInTheDocument();
    expect(screen.getByText(/Ask an administrator to create a worksheet/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create worksheet' })).not.toBeInTheDocument();
  });

  it('offers an admin a way to create the first worksheet', async () => {
    renderApp({ routes: { ...SESSION(ADMIN), 'GET /api/worksheets': json([]) } });
    expect(await screen.findByText('No worksheets yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Create worksheet' })).toHaveAttribute(
      'href',
      '/admin/worksheets/new',
    );
  });

  it('opens a worksheet by id and draws its grid with values from the API', async () => {
    renderApp({
      route: '/worksheets/21',
      routes: { ...SESSION(PLANNER), ...WORKSHEET_ROUTES },
    });
    expect(await screen.findByRole('heading', { name: 'Unit plan' })).toBeInTheDocument();
    expect(await screen.findByRole('grid', { name: 'Worksheet' })).toBeInTheDocument();
    expect(
      await screen.findByRole('rowheader', { name: /^Laptops, Product Category/ }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('gridcell', { name: 'Units for Laptops, Q1 2026: 300, editable' }),
    ).toBeInTheDocument();
  });

  it('says a worksheet of a tree-format model cannot open yet', async () => {
    renderApp({
      route: '/worksheets/7',
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets/7': json(WORKSHEET),
        'GET /api/model': json(TREE_MODEL),
      },
    });
    expect(await screen.findByText('This worksheet cannot open yet')).toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
  });

  it('shows an error with Retry when the worksheet data cannot be loaded', async () => {
    renderApp({
      route: '/worksheets/21',
      routes: {
        ...SESSION(PLANNER),
        ...WORKSHEET_ROUTES,
        'GET /api/model': errorResponse(500, 'internal', 'The model is unavailable'),
      },
    });
    expect(await screen.findByText('The worksheet data could not be loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('shows a not-found message for a missing worksheet instead of a retry', async () => {
    renderApp({
      route: '/worksheets/99',
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets/99': errorResponse(404, 'not_found', 'Worksheet 99 does not exist'),
      },
    });
    expect(await screen.findByRole('heading', { name: 'Worksheet not found' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to worksheets' })).toHaveAttribute('href', '/');
  });

  it('shows a not-found page for an unknown route', async () => {
    renderApp({ route: '/nowhere', routes: SESSION(PLANNER) });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('navigates between pages with the primary navigation', async () => {
    const user = userEvent.setup();
    renderApp({ routes: { ...SESSION(ADMIN), 'GET /api/worksheets': json([WORKSHEET]) } });
    await screen.findByRole('link', { name: 'Demand review' });
    await user.click(
      within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('link', {
        name: 'Cubes',
      }),
    );
    await user.click(screen.getByRole('link', { name: 'Admin' }));
    expect(
      await screen.findByRole('heading', { name: 'Administration', level: 1 }),
    ).toBeInTheDocument();
    // Admins see a Worksheets item in both groups; the Planning one opens the worksheet list.
    const planning = screen.getByRole('list', { name: 'Planning' });
    await user.click(within(planning).getByRole('link', { name: 'Worksheets' }));
    expect(await screen.findByRole('link', { name: 'Demand review' })).toBeInTheDocument();
  });
});

describe('admin routes', () => {
  it('shows the Admin group and the admin areas to admins', async () => {
    renderApp({ route: '/admin', routes: SESSION(ADMIN) });
    expect(
      await screen.findByRole('heading', { name: 'Administration', level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Admin' })).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Admin areas' })).getAllByRole('link'),
    ).toHaveLength(6);
  });

  it('hides the Admin group from planners', async () => {
    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) } });
    await screen.findByText(/No worksheets/);
    expect(screen.queryByRole('list', { name: 'Admin' })).not.toBeInTheDocument();
  });

  it('shows a planner who opens /admin an access-required state inside the shell', async () => {
    renderApp({
      route: '/admin',
      routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([WORKSHEET]) },
    });
    expect(
      await screen.findByRole('heading', { name: 'Administrator access required' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to worksheets' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Administration' })).not.toBeInTheDocument();
  });
});

describe('loading states', () => {
  it('shows a busy skeleton while the session loads, then the page', async () => {
    let release: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    renderApp({
      routes: { 'GET /api/me': () => pending, 'GET /api/worksheets': json([]) },
    });
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Loading your session'),
    );
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    release(json(PLANNER));
    await screen.findByText(/No worksheets/);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows a skeleton while the worksheet list loads', async () => {
    let release: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': () => pending } });
    expect(await screen.findByText('Loading worksheets…')).toBeInTheDocument();
    release(json([WORKSHEET]));
    expect(await screen.findByRole('link', { name: 'Demand review' })).toBeInTheDocument();
  });
});

describe('errors and Retry', () => {
  it('shows a full-page error with Retry when the session fails, and recovers', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    renderApp({
      routes: {
        'GET /api/me': () =>
          attempt++ === 0
            ? errorResponse(500, 'internal_error', 'Database is waking up')
            : json(PLANNER),
        'GET /api/worksheets': json([]),
      },
    });
    const alert = await screen.findByRole('alert');
    expect(
      screen.getByRole('heading', { level: 1, name: 'We could not sign you in' }),
    ).toBeVisible();
    expect(alert).toHaveTextContent('Database is waking up');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No worksheets/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows Retry for a failed worksheet list and recovers when the server does', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    renderApp({
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': () =>
          attempt++ === 0 ? errorResponse(503, 'resuming', 'Waking up') : json([WORKSHEET]),
      },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Worksheets could not be loaded');
    // The shell stays usable around the error.
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Demand review' })).toBeInTheDocument();
  });

  it('keeps showing the error with Retry when the retry fails again', async () => {
    const user = userEvent.setup();
    renderApp({
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': errorResponse(500, 'internal_error', 'Still down'),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Still down'));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  });

  it('shows the loading screen while the server cannot be reached', async () => {
    const { fetchImpl } = { fetchImpl: () => Promise.reject(new TypeError('offline')) };
    vi.stubGlobal('fetch', fetchImpl);
    try {
      const { render } = await import('@testing-library/react');
      const { MemoryRouter } = await import('react-router');
      const { App } = await import('./app');
      const { QueryClient } = await import('@tanstack/react-query');
      render(
        <MemoryRouter>
          <App queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />
        </MemoryRouter>,
      );
      // A dropped connection is what a cold start looks like, so the app waits and retries.
      expect(
        await screen.findByRole('heading', { name: 'Loading DemandPro…' }),
      ).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('session expiry', () => {
  it('refreshes once on a 401 and carries on without a redirect', async () => {
    const redirectToLogin = vi.fn();
    let first = true;
    const { calls } = renderApp({
      redirectToLogin,
      routes: {
        'GET /api/me': () => {
          if (first) {
            first = false;
            return errorResponse(401, 'unauthenticated', 'expired');
          }
          return json(PLANNER);
        },
        'POST /auth/refresh': new Response(null, { status: 204 }),
        'GET /api/worksheets': json([WORKSHEET]),
      },
    });
    expect(await screen.findByRole('link', { name: 'Demand review' })).toBeInTheDocument();
    expect(calls.filter((call) => call.key === 'POST /auth/refresh')).toHaveLength(1);
    expect(redirectToLogin).not.toHaveBeenCalled();
  });

  it('redirects to login when the session cannot be refreshed', async () => {
    const redirectToLogin = vi.fn();
    renderApp({
      redirectToLogin,
      routes: {
        'GET /api/me': errorResponse(401, 'unauthenticated', 'expired'),
        'POST /auth/refresh': errorResponse(401, 'unauthenticated', 'no cookie'),
      },
    });
    await waitFor(() => expect(redirectToLogin).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your session has ended');
  });
});
