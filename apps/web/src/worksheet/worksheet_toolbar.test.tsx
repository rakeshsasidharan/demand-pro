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
  answerCells,
} from './api_fixtures';
import { WorksheetGridView } from './grid/worksheet_grid_view';
import { createWorksheetRuntime, type WorksheetToolbarOptions } from './runtime';
import { createMemoryStorage } from './storage';
import { setup, setupSlicerSheet } from './test_support';
import { ScenarioSelect, WorksheetToolbar } from './worksheet_toolbar';

const OPTIONS: WorksheetToolbarOptions = {
  rowDepths: [
    {
      dimensionId: 'product',
      name: 'Product',
      options: [
        { depth: 0, label: 'All products' },
        { depth: 1, label: 'Category' },
        { depth: 2, label: 'Item' },
      ],
    },
    {
      dimensionId: 'location',
      name: 'Location',
      options: [
        { depth: 0, label: 'All locations' },
        { depth: 1, label: 'Region' },
        { depth: 2, label: 'Site' },
      ],
    },
  ],
  timeDepths: [
    { depth: 0, label: 'Year' },
    { depth: 1, label: 'Quarter' },
    { depth: 2, label: 'Week' },
  ],
  slicers: [],
  scenarios: [{ id: 's-plan', name: 'Plan' }],
};

const SLICER_OPTIONS: WorksheetToolbarOptions = {
  ...OPTIONS,
  rowDepths: [OPTIONS.rowDepths[0] as WorksheetToolbarOptions['rowDepths'][number]],
  slicers: [
    {
      dimensionId: 'location',
      name: 'Location',
      allLabel: 'All locations',
      members: [
        { id: 'east', name: 'East', depth: 0 },
        { id: 'x', name: 'Site X', depth: 1 },
        { id: 'west', name: 'West', depth: 0 },
      ],
    },
  ],
};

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
const rows = (world: ReturnType<typeof setup>) =>
  world.controller
    .getViewModel()
    .rows.flatMap((row) => (row.kind === 'member' ? [`${row.dimensionId}:${row.memberId}`] : []));

async function choose(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole('combobox', { name: label }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('WorksheetToolbar', () => {
  it('shows the current depth of each row dimension and of time', () => {
    mount(setup());
    expect(screen.getByRole('toolbar', { name: 'Worksheet view' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Product depth' })).toHaveTextContent('Category');
    expect(screen.getByRole('combobox', { name: 'Location depth' })).toHaveTextContent('Region');
    expect(screen.getByRole('combobox', { name: 'Time depth' })).toHaveTextContent('Quarter');
  });

  it('changes one row dimension depth, clears only its overrides and leaves time alone (D4)', async () => {
    const user = userEvent.setup();
    const world = mount(setup());
    const laptops = world.controller
      .getViewModel()
      .rows.find((row) => row.kind === 'member' && row.memberId === 'laptops');
    if (laptops?.kind !== 'member') throw new Error('laptops row expected');
    act(() => world.controller.toggleMember(laptops.path));
    const east = world.controller
      .getViewModel()
      .rows.find((row) => row.kind === 'member' && row.memberId === 'east');
    if (east?.kind !== 'member') throw new Error('east row expected');
    act(() => world.controller.toggleMember(east.path));
    expect(world.store.getState().rowExpansion.overrides.size).toBe(2);
    const time = world.store.getState().timeExpansion;
    const columns = periods(world);

    await choose(user, 'Product depth', 'Item');

    const state = world.store.getState();
    expect(state.rowExpansion.globalDepth.product).toBe(2);
    // The location override stays; the product one is gone.
    expect([...state.rowExpansion.overrides.keys()]).toEqual([
      expect.stringMatching(/location:east$/),
    ]);
    expect(state.timeExpansion).toBe(time);
    expect(periods(world)).toEqual(columns);
    expect(rows(world)).toContain('product:a');
    expect(screen.getByRole('combobox', { name: 'Product depth' })).toHaveTextContent('Item');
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
    expect(rows(world)).toEqual(expect.arrayContaining(['product:a', 'location:x']));
    expect(screen.getByRole('combobox', { name: 'Product depth' })).toHaveTextContent('Item');
    await user.click(screen.getByRole('button', { name: 'Collapse all rows' }));
    // A collapsed product root is terminal, so the collapsed location root nests under it.
    expect(rows(world)).toEqual(['product:all', 'location:all']);
    expect(screen.getByRole('combobox', { name: 'Location depth' })).toHaveTextContent(
      'All locations',
    );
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

  it('offers no row controls for a worksheet whose rows have no depth choices', () => {
    mount(setup(), { ...OPTIONS, rowDepths: [] });
    expect(screen.queryByRole('button', { name: 'Expand all rows' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand all periods' })).toBeInTheDocument();
  });
});

describe('WorksheetToolbar slicers', () => {
  it('defaults each slicer to All (D10)', () => {
    mount(setupSlicerSheet(), SLICER_OPTIONS);
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveTextContent('All locations');
  });

  it('slices by a member and back to All, leaving the expansion alone', async () => {
    const user = userEvent.setup();
    const world = mount(setupSlicerSheet(), SLICER_OPTIONS);
    const { rowExpansion, timeExpansion } = world.store.getState();
    await choose(user, 'Location', 'Site X');
    expect(world.store.getState().slicers).toEqual({ location: 'x' });
    expect(world.controller.getViewModel().slicers).toEqual({ location: 'x' });
    expect(world.store.getState().rowExpansion).toBe(rowExpansion);
    expect(world.store.getState().timeExpansion).toBe(timeExpansion);
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveTextContent('Site X');

    await choose(user, 'Location', 'All locations');
    expect(world.store.getState().slicers).toEqual({});
  });

  it('shows All for a saved member that is no longer in the dimension', () => {
    const world = setupSlicerSheet();
    world.store.getState().setSlicer('location', 'gone');
    mount(world, SLICER_OPTIONS);
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveTextContent('All locations');
  });
});

describe('ScenarioSelect', () => {
  const scenarios = [
    { id: 's-plan', name: 'Plan' },
    { id: 's-upside', name: 'Upside' },
  ];

  it('is hidden when there is only one scenario (D7)', () => {
    const world = setup();
    const { container } = render(
      <ScenarioSelect
        controller={world.controller}
        store={world.store}
        scenarios={scenarios.slice(0, 1)}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('switches the scenario of the view when there is more than one', async () => {
    const user = userEvent.setup();
    const world = setup();
    world.store.getState().setScenario('s-plan');
    const { rowExpansion, timeExpansion, slicers } = world.store.getState();
    render(
      <ScenarioSelect controller={world.controller} store={world.store} scenarios={scenarios} />,
    );
    expect(screen.getByRole('combobox', { name: 'Scenario' })).toHaveTextContent('Plan');
    await choose(user, 'Scenario', 'Upside');
    expect(world.store.getState().scenarioId).toBe('s-upside');
    expect(world.controller.getViewModel().scenarioId).toBe('s-upside');
    expect(world.store.getState().rowExpansion).toBe(rowExpansion);
    expect(world.store.getState().timeExpansion).toBe(timeExpansion);
    expect(world.store.getState().slicers).toBe(slicers);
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
      members: new Map([
        [PRODUCT_ID, PRODUCT_MEMBERS],
        [TIME_ID, TIME_MEMBERS],
      ]),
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
          rowDimensionIds={WORKSHEET_FIXTURE.rowDimensionIds}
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
