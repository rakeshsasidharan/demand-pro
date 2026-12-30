import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserNavigation } from '../shell/browser_navigation';
import { MAX_RECENT_WORKSHEETS } from '../shell/recent_worksheets';
import { THEME_STORAGE_KEY } from '../theme/use_theme';
import { initialsOf } from './nav_user';
import { ADMIN, json, PLANNER, renderApp, WORKSHEET } from '../test_utils';

const SESSION = (user: typeof ADMIN | typeof PLANNER) => ({ 'GET /api/me': json(user) });
const WORKSHEETS = Array.from({ length: 10 }, (_, index) => ({
  ...WORKSHEET,
  id: String(index + 1),
  name: `Plan ${index + 1}`,
}));

function sidebar(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Primary' });
}

describe('app shell navigation', () => {
  it('shows planning items to a planner and no Admin group', async () => {
    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([WORKSHEET]) } });
    await screen.findByRole('link', { name: 'Demand review' });
    const nav = within(sidebar());
    expect(nav.getByRole('link', { name: 'Worksheets' })).toHaveAttribute('href', '/');
    expect(nav.getByRole('link', { name: 'All worksheets' })).toHaveAttribute('href', '/');
    expect(nav.queryByText('Admin')).not.toBeInTheDocument();
    expect(nav.queryByRole('link', { name: 'Dimensions' })).not.toBeInTheDocument();
    // The scenario and worksheet admin pages are admin-only, so planners get no links to them.
    expect(nav.queryByRole('link', { name: 'Scenarios' })).not.toBeInTheDocument();
    expect(nav.queryByRole('link', { name: 'Manage worksheets' })).not.toBeInTheDocument();
  });

  it('shows the Admin group above Planning to an admin, only for pages that exist', async () => {
    renderApp({ routes: { ...SESSION(ADMIN), 'GET /api/worksheets': json([]) } });
    const admin = await screen.findByRole('list', { name: 'Admin' });
    expect(
      within(admin)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Dimensions', 'Time', 'Cubes', 'Measures']);
    expect(
      within(sidebar())
        .getAllByRole('list', { name: /^(Admin|Planning)$/ })
        .map((list) => list.getAttribute('aria-label')),
    ).toEqual(['Admin', 'Planning']);
    expect(screen.queryByRole('link', { name: 'Reason codes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Imports' })).not.toBeInTheDocument();
  });

  it('lists Worksheets and then Scenarios, each with its sublinks, under Planning', async () => {
    renderApp({ routes: { ...SESSION(ADMIN), 'GET /api/worksheets': json([]) } });
    const planning = await screen.findByRole('list', { name: 'Planning' });
    expect(
      within(planning)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual([
      ['Worksheets', '/'],
      ['All worksheets', '/'],
      ['Manage worksheets', '/admin/worksheets'],
      ['Scenarios', '/admin/scenarios'],
      ['All scenarios', '/admin/scenarios'],
      ['New scenario', '/admin/scenarios?new=1'],
    ]);
  });

  it('highlights the current admin page', async () => {
    renderApp({ route: '/admin/cubes/2', routes: SESSION(ADMIN) });
    // The breadcrumb's current page is also a link (role="link"), so look in the sidebar only.
    const admin = await within(
      await screen.findByRole('navigation', { name: 'Primary' }),
    ).findByRole('list', { name: 'Admin' });
    expect(within(admin).getByRole('link', { name: 'Cubes' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(admin).getByRole('link', { name: 'Measures' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('highlights Scenarios on the scenarios page', async () => {
    renderApp({ route: '/admin/scenarios', routes: SESSION(ADMIN) });
    const planning = await screen.findByRole('list', { name: 'Planning' });
    expect(within(planning).getByRole('link', { name: 'Scenarios' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(planning).getByRole('link', { name: 'New scenario' })).not.toHaveAttribute(
      'aria-current',
    );
    expect(within(planning).getByRole('link', { name: 'Manage worksheets' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('highlights New scenario, not Scenarios, while the new scenario dialog is asked for', async () => {
    renderApp({ route: '/admin/scenarios?new=1', routes: SESSION(ADMIN) });
    const planning = await screen.findByRole('list', { name: 'Planning' });
    expect(within(planning).getByRole('link', { name: 'New scenario' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(planning).getByRole('link', { name: 'Scenarios' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('highlights Manage worksheets on the worksheet definition pages', async () => {
    renderApp({ route: '/admin/worksheets', routes: SESSION(ADMIN) });
    const planning = await screen.findByRole('list', { name: 'Planning' });
    expect(within(planning).getByRole('link', { name: 'Manage worksheets' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(planning).getByRole('link', { name: 'Scenarios' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('shows the breadcrumb of the current route', async () => {
    renderApp({
      route: '/worksheets/7',
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': json([WORKSHEET]),
        'GET /api/worksheets/7': json(WORKSHEET),
      },
    });
    const crumbs = await screen.findByRole('navigation', { name: 'breadcrumb' });
    expect(await within(crumbs).findByText('Demand review')).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(crumbs).getByRole('link', { name: 'Worksheets' })).toHaveAttribute('href', '/');
  });

  it('keeps the breadcrumb on one line: the current page truncates and carries its full name', async () => {
    const name = 'Quarterly demand and supply review for the whole European distribution network';
    renderApp({
      route: '/worksheets/7',
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': json([{ ...WORKSHEET, name }]),
        'GET /api/worksheets/7': json({ ...WORKSHEET, name }),
      },
    });
    const crumbs = await screen.findByRole('navigation', { name: 'breadcrumb' });
    const current = await within(crumbs).findByText(name);
    expect(current).toHaveClass('truncate');
    expect(current).toHaveAttribute('title', name);
    expect(within(crumbs).getByRole('list')).toHaveClass('flex-nowrap');
  });

  it('shows section › page in the breadcrumb on admin pages', async () => {
    renderApp({ route: '/admin/time', routes: { ...SESSION(ADMIN) } });
    const crumbs = await screen.findByRole('navigation', { name: 'breadcrumb' });
    expect(within(crumbs).getByRole('link', { name: 'Admin' })).toHaveAttribute('href', '/admin');
    expect(within(crumbs).getByText('Time')).toHaveAttribute('aria-current', 'page');
  });

  it('lists the worksheet just opened under Worksheets and highlights it', async () => {
    renderApp({
      route: '/worksheets/7',
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': json([WORKSHEET]),
        'GET /api/worksheets/7': json(WORKSHEET),
      },
    });
    const recent = await screen.findByRole('list', { name: 'Recent worksheets' });
    const link = await within(recent).findByRole('link', { name: 'Demand review' });
    expect(link).toHaveAttribute('href', '/worksheets/7');
    expect(link).toHaveAttribute('aria-current', 'page');
  });

  it('keeps the 8 most recent worksheets, newest first', async () => {
    const user = userEvent.setup();
    renderApp({
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': json(WORKSHEETS),
        ...Object.fromEntries(
          WORKSHEETS.map((worksheet) => [`GET /api/worksheets/${worksheet.id}`, json(worksheet)]),
        ),
      },
    });
    for (const worksheet of WORKSHEETS) {
      await user.click(await screen.findByRole('link', { name: worksheet.name }));
      await screen.findByRole('heading', { name: worksheet.name });
      await user.click(screen.getAllByRole('link', { name: 'All worksheets' })[0] as HTMLElement);
    }
    const recent = await screen.findByRole('list', { name: 'Recent worksheets' });
    const names = within(recent)
      .getAllByRole('link')
      .map((link) => link.textContent)
      .filter((text) => text !== 'All worksheets');
    expect(names).toHaveLength(MAX_RECENT_WORKSHEETS);
    expect(names[0]).toBe('Plan 10');
    expect(names.at(-1)).toBe('Plan 3');
  });
});

describe('forbidden state', () => {
  it('shows a planner on /admin/* an in-shell message with a link back', async () => {
    renderApp({
      route: '/admin/cubes',
      routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) },
    });
    expect(
      await screen.findByRole('heading', { name: 'Administrator access required' }),
    ).toBeInTheDocument();
    expect(sidebar()).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to worksheets' })).toHaveAttribute('href', '/');
  });
});

describe('environment badge', () => {
  it('shows the environment on dev', async () => {
    renderApp({
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': json([]),
        'GET /api/health': json({ status: 'ok', environment: 'dev' }),
      },
    });
    expect(await screen.findByTestId('environment-badge')).toHaveTextContent('dev');
  });

  it('shows nothing on prod or when the backend does not say', async () => {
    const view = renderApp({
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': json([]),
        'GET /api/health': json({ status: 'ok', environment: 'prod' }),
      },
    });
    await screen.findByText(/No worksheets/);
    await vi.waitFor(() =>
      expect(view.calls.filter((call) => call.key === 'GET /api/health').length).toBeGreaterThan(1),
    );
    expect(screen.queryByTestId('environment-badge')).not.toBeInTheDocument();
  });
});

describe('sidebar collapse', () => {
  it('toggles with Ctrl+B and remembers the state in the sidebar_state cookie', async () => {
    const user = userEvent.setup();
    const first = renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) } });
    await screen.findByText(/No worksheets/);
    const expanded = () => document.querySelector('[data-slot="sidebar"][data-state]');
    expect(expanded()).toHaveAttribute('data-state', 'expanded');
    await user.keyboard('{Control>}b{/Control}');
    expect(expanded()).toHaveAttribute('data-state', 'collapsed');
    expect(document.cookie).toContain('sidebar_state=false');
    first.unmount();

    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) } });
    await screen.findByText(/No worksheets/);
    expect(expanded()).toHaveAttribute('data-state', 'collapsed');
    await user.keyboard('{Meta>}b{/Meta}');
    expect(expanded()).toHaveAttribute('data-state', 'expanded');
    expect(document.cookie).toContain('sidebar_state=true');
  });

  it('collapses from the trigger in the top bar', async () => {
    const user = userEvent.setup();
    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) } });
    await screen.findByText(/No worksheets/);
    await user.click(document.querySelector('[data-slot="sidebar-trigger"]') as HTMLElement);
    expect(document.querySelector('[data-slot="sidebar"][data-state]')).toHaveAttribute(
      'data-state',
      'collapsed',
    );
  });

  it('keeps the logo and the account avatar as 32 px tiles that fill the icon rail', async () => {
    document.cookie = 'sidebar_state=false; path=/';
    renderApp({ routes: { ...SESSION(ADMIN), 'GET /api/worksheets': json([]) } });
    await screen.findByText(/No worksheets/);
    expect(document.querySelector('[data-slot="sidebar"][data-state]')).toHaveAttribute(
      'data-state',
      'collapsed',
    );

    // In icon mode a size="lg" menu button shrinks to 32 x 32 px with no padding, so the first
    // child must itself be a 32 px square or it ends up off-centre and clipped (#112).
    for (const testId of ['sidebar-logo', 'user-avatar']) {
      const tile = screen.getByTestId(testId);
      expect(tile).toHaveClass('size-8', 'aspect-square', 'shrink-0', 'justify-center');
      const button = tile.closest('[data-sidebar="menu-button"]');
      expect(button).toHaveAttribute('data-size', 'lg');
      expect(button?.firstElementChild).toBe(tile);
    }
    expect(screen.getByTestId('user-avatar')).toHaveTextContent(/^A$/);
    expect(screen.getByRole('button', { name: /ada@example\.test/ })).toBeInTheDocument();
    document.cookie = 'sidebar_state=true; path=/';
  });
});

describe('initialsOf', () => {
  it('takes the first letters of up to two words before the @', () => {
    expect(initialsOf('ada.lovelace@example.test')).toBe('AL');
    expect(initialsOf('grace_brewster-hopper@example.test')).toBe('GB');
    expect(initialsOf('pat+plans@example.test')).toBe('PP');
    expect(initialsOf('ada@example.test')).toBe('A');
  });

  it('falls back to ? when there is nothing to take', () => {
    expect(initialsOf('@example.test')).toBe('?');
    expect(initialsOf('')).toBe('?');
  });
});

describe('user menu', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.classList.remove('dark');
  });

  it('shows the email and role, opens from the keyboard, and links to the legal pages', async () => {
    const user = userEvent.setup();
    renderApp({ routes: { ...SESSION(ADMIN), 'GET /api/worksheets': json([]) } });
    const trigger = await screen.findByRole('button', {
      name: /ada@example\.test/,
    });
    trigger.focus();
    await user.keyboard('{Enter}');
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('Admin')).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    expect(within(menu).getByRole('menuitem', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
  });

  it('shows Planner for a planner', async () => {
    const user = userEvent.setup();
    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) } });
    await user.click(await screen.findByRole('button', { name: /pat@example\.test/ }));
    expect(within(await screen.findByRole('menu')).getByText('Planner')).toBeInTheDocument();
  });

  it('changes the theme', async () => {
    const user = userEvent.setup();
    renderApp({ routes: { ...SESSION(PLANNER), 'GET /api/worksheets': json([]) } });
    await user.click(await screen.findByRole('button', { name: /pat@example\.test/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Dark' }));
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(document.documentElement).toHaveClass('dark');
  });

  it('signs out through POST /auth/logout and then leaves the app', async () => {
    const user = userEvent.setup();
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    const { calls } = renderApp({
      routes: {
        ...SESSION(PLANNER),
        'GET /api/worksheets': json([]),
        'POST /auth/logout': new Response(null, { status: 204 }),
      },
    });
    await user.click(await screen.findByRole('button', { name: /pat@example\.test/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/signed-out'));
    expect(calls.some((call) => call.key === 'POST /auth/logout')).toBe(true);
  });
});
