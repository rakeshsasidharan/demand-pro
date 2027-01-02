import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  INTERSECTIONS,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  answerCells,
} from '../worksheet/api_fixtures';
import { attributeSetup as setup } from '../worksheet/attribute_test_support';
import { WorksheetGridView } from '../worksheet/grid/worksheet_grid_view';
import { createWorksheetRuntime, type WorksheetToolbarOptions } from '../worksheet/runtime';
import { createMemoryStorage } from '../worksheet/storage';
import { WorksheetToolbar } from './worksheet_toolbar';

const OPTIONS: WorksheetToolbarOptions = {
  timeDepths: [
    { depth: 0, label: 'Year' },
    { depth: 1, label: 'Quarter' },
    { depth: 2, label: 'Week' },
  ],
  scenarios: [{ id: 's-plan', name: 'Plan' }],
  dimensionNames: { server: 'Server', site: 'Site' },
};

const TURIN = [{ attributeId: 'family', valueId: 'turin' }];

function mount(world: ReturnType<typeof setup>, options: WorksheetToolbarOptions = OPTIONS) {
  render(
    <TooltipProvider>
      <WorksheetToolbar controller={world.controller} store={world.store} options={options} />
    </TooltipProvider>,
  );
  return world;
}

const periods = (world: ReturnType<typeof setup>) =>
  world.controller.getViewModel().columns.map((column) => column.periodId);
/** The group rows as `attribute:value`, `all` for the All row. */
const rows = (world: ReturnType<typeof setup>) =>
  world.controller
    .getViewModel()
    .rows.flatMap((row) =>
      row.kind === 'group' ? [row.level === 0 ? 'all' : `${row.attributeId}:${row.valueId}`] : [],
    );

async function choose(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole('combobox', { name: label }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('WorksheetToolbar', () => {
  it('has the cell legend next to the keyboard shortcuts', () => {
    mount(setup());
    const toolbar = screen.getByRole('toolbar', { name: 'Worksheet view' });
    expect(within(toolbar).getByRole('button', { name: 'Cell legend' })).toBeInTheDocument();
    expect(within(toolbar).getByRole('button', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
  });

  it('shows the row depth and the time depth, and no slicer', () => {
    mount(setup());
    expect(screen.getByRole('toolbar', { name: 'Worksheet view' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Row depth' })).toHaveTextContent('Family');
    expect(screen.getByRole('combobox', { name: 'Time depth' })).toHaveTextContent('Quarter');
    expect(screen.getAllByRole('combobox')).toHaveLength(2);
  });

  it('offers All, then each row attribute, as the row depth', async () => {
    const user = userEvent.setup();
    mount(setup());
    await user.click(screen.getByRole('combobox', { name: 'Row depth' }));
    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
      'All',
      'Family',
      'Vendor',
      'Server Type',
      'Region',
    ]);
  });

  it('changes the row depth, clears the row overrides and leaves time alone (D4)', async () => {
    const user = userEvent.setup();
    const world = mount(setup());
    act(() => world.controller.toggleRow(TURIN));
    expect(world.store.getState().rowExpansion.overrides.size).toBe(1);
    const time = world.store.getState().timeExpansion;
    const columns = periods(world);

    await choose(user, 'Row depth', 'Vendor');

    const state = world.store.getState();
    expect(state.rowExpansion.globalDepth).toBe(2);
    expect(state.rowExpansion.overrides.size).toBe(0);
    expect(state.timeExpansion).toBe(time);
    expect(periods(world)).toEqual(columns);
    expect(rows(world)).toEqual([
      'all',
      'family:turin',
      'vendor:altos',
      'vendor:beta',
      'family:genoa',
      'vendor:altos',
    ]);
    expect(screen.getByRole('combobox', { name: 'Row depth' })).toHaveTextContent('Vendor');

    await choose(user, 'Row depth', 'All');
    expect(rows(world)).toEqual(['all']);
    // The measures sit under the collapsed All row, with no extra row.
    expect(world.controller.getViewModel().rows.map((row) => row.key)).toEqual([
      '',
      '#units',
      '#capacity',
    ]);
  });

  it('changes the time depth without affecting the rows', async () => {
    const user = userEvent.setup();
    const world = mount(setup());
    const before = world.store.getState().rowExpansion;
    await choose(user, 'Time depth', 'Week');
    expect(world.controller.timeDepth()).toBe(2);
    expect(periods(world)).toEqual(['w1', 'w2', 'w3', 'w4']);
    expect(world.store.getState().rowExpansion).toBe(before);
    await choose(user, 'Time depth', 'Year');
    expect(periods(world)).toEqual(['y25']);
  });

  it('expands and collapses all rows without affecting the periods', async () => {
    const user = userEvent.setup();
    const world = mount(setup());
    const time = world.store.getState().timeExpansion;
    await user.click(screen.getByRole('button', { name: 'Expand all rows' }));
    expect(rows(world)).toEqual(
      expect.arrayContaining(['server.main:t1', 'region:emea', 'region:americas']),
    );
    expect(screen.getByRole('combobox', { name: 'Row depth' })).toHaveTextContent('Region');
    await user.click(screen.getByRole('button', { name: 'Collapse all rows' }));
    expect(rows(world)).toEqual(['all']);
    expect(screen.getByRole('combobox', { name: 'Row depth' })).toHaveTextContent('All');
    expect(world.store.getState().timeExpansion).toBe(time);
  });

  it('expands and collapses all periods without affecting the rows', async () => {
    const user = userEvent.setup();
    const world = mount(setup());
    const rowExpansion = world.store.getState().rowExpansion;
    await user.click(screen.getByRole('button', { name: 'Expand all periods' }));
    expect(periods(world)).toEqual(['w1', 'w2', 'w3', 'w4']);
    expect(screen.getByRole('combobox', { name: 'Time depth' })).toHaveTextContent('Week');
    await user.click(screen.getByRole('button', { name: 'Collapse all periods' }));
    expect(periods(world)).toEqual(['y25']);
    expect(screen.getByRole('combobox', { name: 'Time depth' })).toHaveTextContent('Year');
    expect(world.store.getState().rowExpansion).toBe(rowExpansion);
  });

  it('names the Expand all and Collapse all buttons in a tooltip', async () => {
    const user = userEvent.setup();
    mount(setup());
    await user.hover(screen.getByRole('button', { name: 'Expand all periods' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Expand all periods');
  });

  it('toggles period totals, off by default (D11)', async () => {
    const user = userEvent.setup();
    const world = mount(setup());
    const totals = screen.getByRole('checkbox', { name: 'Period totals' });
    expect(totals).not.toBeChecked();
    expect(world.controller.getViewModel().columns.some((c) => c.kind === 'total')).toBe(false);
    const rowExpansion = world.store.getState().rowExpansion;
    await user.click(totals);
    expect(totals).toBeChecked();
    expect(world.store.getState().showTotals).toBe(true);
    expect(world.controller.getViewModel().columns.some((c) => c.kind === 'total')).toBe(true);
    expect(world.store.getState().rowExpansion).toBe(rowExpansion);
    await user.click(totals);
    expect(world.store.getState().showTotals).toBe(false);
  });

  it('has the search, the filter and the keyboard help', () => {
    mount(setup());
    expect(screen.getByRole('button', { name: /Search/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Keyboard/ })).toBeInTheDocument();
  });
});

describe('WorksheetToolbar with the grid', () => {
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

  it('updates the grid rows and columns, each control only its own axis', async () => {
    const user = userEvent.setup();
    const runtime = createWorksheetRuntime({
      worksheet: WORKSHEET_FIXTURE,
      model: MODEL,
      members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
      time: TIME_MEMBERS,
      intersections: new Map([['cube-demand', INTERSECTIONS]]),
      fetcher: {
        cellsQuery: vi.fn((query) => Promise.resolve(answerCells(query))),
        versions: vi.fn(),
      },
      storage: createMemoryStorage(),
    });
    render(
      <TooltipProvider>
        <WorksheetToolbar
          controller={runtime.controller}
          store={runtime.store}
          options={runtime.toolbar}
        />
        <WorksheetGridView
          controller={runtime.controller}
          cache={runtime.cache}
          interaction={runtime.interaction}
          dimensions={runtime.dimensions}
          dimensionNames={runtime.dimensionNames}
          timeIndex={runtime.timeIndex}
          measures={runtime.measures}
        />
      </TooltipProvider>,
    );
    const grid = screen.getByRole('grid');
    expect(within(grid).queryByText('Laptop A')).not.toBeInTheDocument();
    expect(within(grid).getByText('Q1 2026')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Expand all rows' }));
    await waitFor(() => expect(within(grid).getByText('Laptop A')).toBeInTheDocument());
    expect(within(grid).getByText('Q1 2026')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Collapse all periods' }));
    await waitFor(() => expect(within(grid).queryByText('Q1 2026')).not.toBeInTheDocument());
    expect(within(grid).getByText('2026')).toBeInTheDocument();
    expect(within(grid).getByText('Laptop A')).toBeInTheDocument();
    runtime.dispose();
  });
});
