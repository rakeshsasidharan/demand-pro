import type { AttributeCellQuery, AttributeCellQueryResult } from '@demandpro/domain';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  INTERSECTIONS,
  ITEM_ID,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  lastValueOf,
} from '../worksheet/api_fixtures';
import { attributeSetup as setup } from '../worksheet/attribute_test_support';
import { WorksheetGridView } from '../worksheet/grid/worksheet_grid_view';
import { createWorksheetRuntime } from '../worksheet/runtime';
import { createMemoryStorage } from '../worksheet/storage';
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
      world.controller.setFilterValues('family', ['turin']);
      world.controller.setFilterText('t-');
    });
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(screen.getByText('the grid')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(world.store.getState().filter).toBeUndefined();
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });

  it('replaces the grid with an empty state when no row matches, and clears from there', async () => {
    const user = userEvent.setup();
    const world = setup();
    render(
      <FilterStatus controller={world.controller}>
        <p>the grid</p>
      </FilterStatus>,
    );
    act(() => world.controller.setFilterText('no such server'));
    expect(screen.getByText('No members match the filter')).toBeInTheDocument();
    expect(screen.queryByText('the grid')).not.toBeInTheDocument();
    expect(screen.getByText(BANNER)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(world.store.getState().filter).toBeUndefined();
    expect(screen.getByText('the grid')).toBeInTheDocument();
    expect(screen.queryByText('No members match the filter')).not.toBeInTheDocument();
  });

  it('keeps every total unchanged by filters (D6)', async () => {
    // The server's values depend only on the row path asked for: Laptops is 300 in Q1.
    const VALUES: Record<string, number> = {
      '': 350,
      'c-laptops': 300,
      'p-a': 100,
      'p-b': 200,
      'c-desktops': 50,
    };
    const cellsQuery = vi.fn((query: AttributeCellQuery): Promise<AttributeCellQueryResult> =>
      Promise.resolve({
        versions: { model: 4, scenario: 9 },
        values: query.rows.map((row) =>
          query.measureIds.map(() =>
            query.periodIds.map(() => VALUES[lastValueOf(row.path)] ?? null),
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
      members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
      time: TIME_MEMBERS,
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
    act(() => runtime.controller.setFilterValues(ITEM_ID, ['p-a']));
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(within(screen.getByRole('grid')).queryByText('Desktops')).not.toBeInTheDocument();
    await waitFor(() => expect(laptopsQ1()).toHaveTextContent('300'));
    // Filters never reach the server: every query asks for whole row paths.
    for (const [query] of cellsQuery.mock.calls) {
      expect(JSON.stringify(query)).not.toContain('filter');
    }
    runtime.dispose();
  });
});
