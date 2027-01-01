import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
import { MODEL, TREE_MODEL } from '../worksheet/api_fixtures';
import { OPENED_AT_KEY } from '../shell/recent_worksheets';
import { ADMIN, errorResponse, json, PLANNER, renderApp, WORKSHEET } from '../test_utils';
import { NotFoundPage } from './not_found_page';
import { SignedOutPage } from './signed_out_page';
import { openedCaption } from './worksheet_list_page';

const SECOND = { ...WORKSHEET, id: '8', name: 'Supply plan', measureIds: ['m-units', 'm-other'] };

describe('worksheet list', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('shows a card per worksheet with its cube, measures and last opened time', async () => {
    window.localStorage.setItem(OPENED_AT_KEY, JSON.stringify({ '7': '2026-12-18T10:00:00.000Z' }));
    renderApp({
      routes: {
        'GET /api/me': json(PLANNER),
        'GET /api/worksheets': json([{ ...WORKSHEET, measureIds: ['m-units'] }, SECOND]),
        'GET /api/model': json(MODEL),
      },
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Worksheets' })).toBeVisible();
    const list = await screen.findByRole('list', { name: 'Worksheets' });
    const [first, second] = within(list).getAllByRole('listitem');
    expect(
      within(first as HTMLElement).getByRole('link', { name: 'Demand review' }),
    ).toHaveAttribute('href', '/worksheets/7');
    expect(await within(first as HTMLElement).findByText('Demand · 1 measure')).toBeVisible();
    expect(first).toHaveTextContent('Last opened Dec 18, 2026');
    expect(second).toHaveTextContent('Not opened yet');
    expect(second).toHaveTextContent('2 measures');
  });

  it('still lists the worksheets when the model cannot be loaded, without the cube', async () => {
    renderApp({
      routes: {
        'GET /api/me': json(PLANNER),
        'GET /api/worksheets': json([WORKSHEET]),
        'GET /api/model': errorResponse(500, 'internal_error', 'Boom'),
      },
    });
    const card = (await screen.findByRole('link', { name: 'Demand review' })).closest(
      '[role="listitem"]',
    );
    expect(card).toHaveTextContent('1 measure');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('filters the cards with the search box and says when nothing matches', async () => {
    const user = userEvent.setup();
    renderApp({
      routes: {
        'GET /api/me': json(PLANNER),
        'GET /api/worksheets': json([WORKSHEET, SECOND]),
        'GET /api/model': json(MODEL),
      },
    });
    const search = await screen.findByRole('searchbox', { name: 'Search worksheets' });
    await user.type(search, 'supply');
    const list = screen.getByRole('list', { name: 'Worksheets' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByRole('link', { name: 'Supply plan' })).toBeVisible();
    await user.clear(search);
    await user.type(search, 'zzz');
    expect(screen.getByText('No matches')).toBeVisible();
    expect(screen.getByText(/No worksheets match “zzz”/)).toBeVisible();
    expect(screen.queryByRole('list', { name: 'Worksheets' })).not.toBeInTheDocument();
  });

  it('has no search box when there are no worksheets', async () => {
    renderApp({ routes: { 'GET /api/me': json(PLANNER), 'GET /api/worksheets': json([]) } });
    expect(await screen.findByText('No worksheets yet')).toBeVisible();
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  });

  it('truncates a long name and keeps the card in the grid', async () => {
    const name = 'A very long worksheet name '.repeat(8).trim();
    renderApp({
      routes: {
        'GET /api/me': json(PLANNER),
        'GET /api/worksheets': json([{ ...WORKSHEET, name }]),
        'GET /api/model': json(MODEL),
      },
    });
    expect(await screen.findByRole('link', { name })).toHaveClass('truncate');
  });
});

describe('openedCaption', () => {
  it('formats the date and says when a worksheet was never opened', () => {
    expect(openedCaption('2026-01-05T23:30:00.000Z')).toBe('Last opened Jan 5, 2026');
    expect(openedCaption(undefined)).toBe('Not opened yet');
  });
});

describe('admin overview', () => {
  const routes = {
    'GET /api/me': json(ADMIN),
    'GET /api/worksheets': json([WORKSHEET, SECOND]),
    'GET /api/model': json({
      ...TREE_MODEL,
      timeConfiguration: {
        type: 'gregorian_iso',
        weekStartDay: 1,
        horizonStartYear: 2025,
        horizonEndYear: 2027,
      },
    }),
  };

  it('shows a card per area, each with an icon, a description and a count', async () => {
    renderApp({ route: '/admin', routes });
    expect(await screen.findByRole('heading', { level: 1, name: 'Administration' })).toBeVisible();
    const list = screen.getByRole('list', { name: 'Admin areas' });
    const cards = within(list).getAllByRole('listitem');
    expect(cards).toHaveLength(6);
    expect(within(list).getByRole('link', { name: 'Dimensions and members' })).toHaveAttribute(
      'href',
      '/admin/dimensions',
    );
    const text = (name: string) =>
      within(list).getByRole('link', { name }).closest('[role="listitem"]');
    expect(await within(list).findByText('2025–2027')).toBeVisible();
    expect(text('Dimensions and members')).toHaveTextContent('2');
    expect(text('Cubes and intersections')).toHaveTextContent('1');
    expect(text('Measures')).toHaveTextContent('1');
    expect(text('Scenarios')).toHaveTextContent('2');
    for (const card of cards) {
      expect(card.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(within(card).getAllByRole('link')).toHaveLength(1);
    }
  });

  it('says time is not set until it is configured', async () => {
    renderApp({
      route: '/admin',
      routes: { ...routes, 'GET /api/model': json(TREE_MODEL) },
    });
    expect(await screen.findByText('Not set')).toBeVisible();
  });

  it('keeps the cards when the counts cannot be loaded', async () => {
    renderApp({
      route: '/admin',
      routes: {
        'GET /api/me': json(ADMIN),
        'GET /api/worksheets': errorResponse(500, 'internal_error', 'Boom'),
        'GET /api/model': errorResponse(500, 'internal_error', 'Boom'),
      },
    });
    const list = await screen.findByRole('list', { name: 'Admin areas' });
    expect(within(list).getAllByRole('link')).toHaveLength(6);
    expect(document.querySelector('[data-slot="badge"]')).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('not found page', () => {
  it('is a centred card with the way back to the worksheets', () => {
    render(
      <MemoryRouter>
        <NotFoundPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to worksheets' })).toHaveAttribute('href', '/');
    expect(document.querySelector('[data-slot="card"]')).toHaveClass('max-w-sm');
  });
});

describe('sign-in page', () => {
  it('shows the product, the Google button and the legal links under the card', () => {
    render(
      <MemoryRouter>
        <SignedOutPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'DemandPro' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Sign in with Google' })).toHaveAttribute(
      'href',
      '/auth/login',
    );
    const card = document.querySelector('[data-slot="card"]') as HTMLElement;
    const terms = screen.getByRole('link', { name: 'Terms of Service' });
    expect(card).not.toContainElement(terms);
    expect(terms).toHaveAttribute('href', '/terms');
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
  });
});
