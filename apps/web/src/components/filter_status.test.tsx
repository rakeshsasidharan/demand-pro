import type { CellQuery, CellQueryResult } from '@demandpro/domain';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  INTERSECTIONS,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_ID,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
} from '../worksheet/api_fixtures';
import { WorksheetGridView } from '../worksheet/grid/worksheet_grid_view';
import { createWorksheetRuntime } from '../worksheet/runtime';
import { createMemoryStorage } from '../worksheet/storage';
import { setup } from '../worksheet/test_support';
import { FilterStatus } from './filter_status';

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

const BANNER = 'Filtered view — totals include all members';

describe('FilterStatus', () => {
  it('shows the grid alone while nothing is filtered', () => {
    const world = setup();
    render(
      <FilterStatus controller={world.controller}>
        <p>the grid</p>
      </FilterStatus>,
    );
    expect(screen.getByText('the grid')).toBeInTheDocument();
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });

  it('shows the D6 banner while filtered, and Clear filters removes every filter', async () => {
    const user = userEvent.setup();
    const world = setup();
    render(
      <FilterStatus controller={world.controller}>
        <p>the grid</p>
      </FilterStatus>,
    );
    act(() => {
      world.controller.setFilter('product', { memberIds: ['laptops'] });
      world.controller.setFilter('location', { text: 'site' });
    });
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(screen.getByText('the grid')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(world.store.getState().filters).toEqual({});
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });

  it('replaces the grid with an empty state when no member matches, and clears from there', async () => {
    const user = userEvent.setup();
    const world = setup();
    render(
      <FilterStatus controller={world.controller}>
        <p>the grid</p>
      </FilterStatus>,
    );
    act(() => world.controller.setFilter('product', { text: 'no such product' }));
    expect(screen.getByText('No members match the filter')).toBeInTheDocument();
    expect(screen.queryByText('the grid')).not.toBeInTheDocument();
    expect(screen.getByText(BANNER)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(world.store.getState().filters).toEqual({});
    expect(screen.getByText('the grid')).toBeInTheDocument();
    expect(screen.queryByText('No members match the filter')).not.toBeInTheDocument();
  });

  it('keeps every total unchanged by filters (D6)', async () => {
    // The server's values depend only on the members asked for: Laptops is 300 in Q1.
    const VALUES: Record<string, number> = {
      'p-all': 350,
      'p-laptops': 300,
      'p-a': 100,
      'p-b': 200,
      'p-desktops': 50,
    };
    const cellsQuery = vi.fn((query: CellQuery): Promise<CellQueryResult> =>
      Promise.resolve({
        versions: { model: 4, scenario: 9 },
        values: query.rows.map((row) =>
          query.measureIds.map(() =>
            query.periodIds.map(() => VALUES[row.members[PRODUCT_ID] as string] ?? null),
          ),
        ),
        meta: query.rows.map(() => query.measureIds.map(() => ({ editable: true }))),
        lockedPeriods: [],
        cellFlags: query.rows.map(() => query.measureIds.map(() => query.periodIds.map(() => 0))),
      }),
    );
    const runtime = createWorksheetRuntime({
      worksheet: WORKSHEET_FIXTURE,
      model: MODEL,
      members: new Map([
        [PRODUCT_ID, PRODUCT_MEMBERS],
        [TIME_ID, TIME_MEMBERS],
      ]),
      intersections: new Map([['cube-demand', INTERSECTIONS]]),
      fetcher: { cellsQuery, versions: vi.fn() },
      storage: createMemoryStorage(),
    });
    render(
      <TooltipProvider>
        <FilterStatus controller={runtime.controller}>
          <WorksheetGridView
            controller={runtime.controller}
            cache={runtime.cache}
            interaction={runtime.interaction}
            dimensions={runtime.dimensions}
            dimensionNames={runtime.dimensionNames}
            rowDimensionIds={WORKSHEET_FIXTURE.rowDimensionIds}
            timeIndex={runtime.timeIndex}
            measures={runtime.measures}
          />
        </FilterStatus>
      </TooltipProvider>,
    );
    const laptopsQ1 = () =>
      within(screen.getByRole('grid')).getByRole('gridcell', {
        name: /^Units for Laptops, Q1 2026: /,
      });
    await waitFor(() => expect(laptopsQ1()).toHaveTextContent('300'));

    // Only Laptop A is chosen: Laptops stays, and still totals both laptops.
    act(() => runtime.controller.setFilter(PRODUCT_ID, { memberIds: ['p-a'] }));
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(within(screen.getByRole('grid')).queryByText('Desktops')).not.toBeInTheDocument();
    await waitFor(() => expect(laptopsQ1()).toHaveTextContent('300'));
    // Filters never reach the server: every query asks for whole members.
    for (const [query] of cellsQuery.mock.calls) {
      expect(JSON.stringify(query)).not.toContain('filter');
    }
    runtime.dispose();
  });
});
