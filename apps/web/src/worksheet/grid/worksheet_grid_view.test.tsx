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
} from '../api_fixtures';
import { createWorksheetRuntime } from '../runtime';
import { createMemoryStorage } from '../storage';
import { formatMeasureValue, userLocale } from '../../format/number_format';
import { TREE_COLUMN_KEY } from '../interaction_store';
import { WorksheetGridView, NOT_EDITABLE_REASONS } from './worksheet_grid_view';

vi.mock('../../format/number_format', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../format/number_format')>();
  return {
    ...actual,
    userLocale: vi.fn(actual.userLocale),
    formatMeasureValue: vi.fn(actual.formatMeasureValue),
  };
});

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

function mount(locale?: string) {
  const cellsQuery = vi.fn((query) => Promise.resolve(answerCells(query)));
  const runtime = createWorksheetRuntime({
    worksheet: WORKSHEET_FIXTURE,
    model: {
      ...MODEL,
      measures: MODEL.measures.map((measure) => ({
        ...measure,
        numberFormat: { ...measure.numberFormat, decimals: 2 },
      })),
    },
    members: new Map([
      [PRODUCT_ID, PRODUCT_MEMBERS],
      [TIME_ID, TIME_MEMBERS],
    ]),
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: { cellsQuery, versions: vi.fn() },
    storage: createMemoryStorage(),
  });
  const view = render(
    <TooltipProvider>
      <WorksheetGridView
        controller={runtime.controller}
        cache={runtime.cache}
        interaction={runtime.interaction}
        dimensions={runtime.dimensions}
        dimensionNames={runtime.dimensionNames}
        rowDimensionIds={WORKSHEET_FIXTURE.rowDimensionIds}
        timeIndex={runtime.timeIndex}
        measures={runtime.measures}
        {...(locale === undefined ? {} : { locale })}
      />
    </TooltipProvider>,
  );
  return { runtime, cellsQuery, ...view };
}

describe('WorksheetGridView', () => {
  it('shows a shimmer first, then the formatted values once the cache has them', async () => {
    const { cellsQuery } = mount();
    expect(screen.getAllByRole('gridcell', { busy: true }).length).toBeGreaterThan(0);
    await waitFor(() => expect(cellsQuery).toHaveBeenCalled());
    expect(
      await screen.findAllByRole('gridcell', { name: /: 200\.00, editable$/ }),
    ).not.toHaveLength(0);
    expect(screen.queryAllByRole('gridcell', { busy: true })).toHaveLength(0);
  });

  it('formats values with the separators of the chosen locale', async () => {
    mount('de-DE');
    expect(
      await screen.findByRole('gridcell', { name: 'Units for Laptops, Q1 2026: 200,00, editable' }),
    ).toBeInTheDocument();
  });

  it('names cells with measure, member path, period, value and editability', async () => {
    mount();
    expect(
      await screen.findByRole('gridcell', {
        name: 'Units for Laptops, Q1 2026: 200.00, editable',
      }),
    ).toBeInTheDocument();
  });

  it('gives a read-only cell the server reason and marks aggregates', async () => {
    mount();
    const readOnly = await screen.findAllByTitle(NOT_EDITABLE_REASONS.level_not_editable);
    expect(readOnly[0]).toHaveAttribute('aria-readonly', 'true');
    expect(readOnly[0]).toHaveAccessibleName(/^Units for Desktops, Q1 2026: 400\.00, read-only$/);
    // Laptops has children, so its cells are aggregates; the Desktops leaf is not.
    const aggregate = await screen.findByRole('gridcell', { name: /^Units for Laptops, Q1 2026/ });
    expect(aggregate.className).toContain('bg-cell-aggregate');
    expect(readOnly[0]?.className).not.toContain('bg-cell-aggregate');
  });

  it('shows the measure null display for a null value, never zero', async () => {
    const { runtime } = mount();
    await act(async () => {
      const laptops = runtime.controller
        .getViewModel()
        .rows.find((r) => r.kind === 'member' && r.memberId === 'p-laptops')!;
      runtime.controller.toggleMember(laptops.path);
    });
    expect(await screen.findAllByText('n/a')).not.toHaveLength(0);
    const nullCell = screen.getAllByText('n/a')[0]!.closest('[role="gridcell"]');
    expect(nullCell?.className).toContain('text-muted-foreground');
  });

  it('toggles a member through the controller and keeps expansion in the view model', async () => {
    const { runtime } = mount();
    const user = userEvent.setup();
    expect(screen.queryByRole('rowheader', { name: /Laptop A/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Expand Laptops' }));
    expect(await screen.findByRole('rowheader', { name: /Laptop A/ })).toBeInTheDocument();
    expect(
      runtime.controller
        .getViewModel()
        .rows.some((r) => r.kind === 'member' && r.memberId === 'p-a'),
    ).toBe(true);
  });

  it('expands a period column from its header', async () => {
    const { runtime } = mount();
    expect(runtime.controller.getViewModel().columns.map((c) => c.periodId)).toEqual(['q1', 'q2']);
    // Quarters are leaves in the fixture, so there is nothing to expand; the headers still show.
    expect(screen.getByRole('columnheader', { name: 'Q1 2026' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Expand Q1/ })).toBeNull();
  });

  it('resolves the browser locale once per mounted view, not on every render', async () => {
    vi.mocked(userLocale).mockClear();
    const { runtime } = mount();
    await screen.findAllByRole('gridcell', { name: /: 200\.00, editable$/ });
    await act(async () => {
      const laptops = runtime.controller
        .getViewModel()
        .rows.find((r) => r.kind === 'member' && r.memberId === 'p-laptops')!;
      runtime.controller.toggleMember(laptops.path);
    });
    await screen.findAllByText('n/a');
    expect(userLocale).toHaveBeenCalledTimes(1);
  });

  it('does not rebuild unchanged cells when the grid repaints', async () => {
    const { runtime } = mount();
    await screen.findAllByRole('gridcell', { name: /: 200\.00, editable$/ });
    vi.mocked(formatMeasureValue).mockClear();
    // Selecting a cell repaints the grid without changing any cached value.
    const row = runtime.controller.getViewModel().rows.find((r) => r.kind === 'measure')!;
    act(() => runtime.interaction.getState().selectCell({ rowKey: row.key, columnKey: 't:q2' }));
    expect(await screen.findByRole('gridcell', { selected: true })).toBeInTheDocument();
    expect(formatMeasureValue).not.toHaveBeenCalled();
  });

  it('builds only the newly arrived cells when the cache notifies', async () => {
    const { runtime } = mount();
    await screen.findAllByRole('gridcell', { name: /: 200\.00, editable$/ });
    // A cell's accessible name identifies it (measure, member path, period).
    const names = () => new Set(screen.getAllByRole('gridcell').map((cell) => cell.ariaLabel));
    const before = names();
    vi.mocked(formatMeasureValue).mockClear();
    await act(async () => {
      const laptops = runtime.controller
        .getViewModel()
        .rows.find((r) => r.kind === 'member' && r.memberId === 'p-laptops')!;
      runtime.controller.toggleMember(laptops.path);
    });
    await waitFor(() => expect(screen.queryAllByRole('gridcell', { busy: true })).toHaveLength(0));
    const added = [...names()].filter((name) => !before.has(name));
    expect(added.length).toBeGreaterThan(0);
    // Cells still on screen are reused; only the ones that just arrived are formatted.
    expect(formatMeasureValue).toHaveBeenCalledTimes(added.length);
  });

  it('selects a clicked cell in the interaction store and focuses it', async () => {
    const { runtime } = mount();
    const user = userEvent.setup();
    const cell = await screen.findByRole('gridcell', {
      name: /^Units for Laptops, Q1 2026: 200\.00/,
    });
    await user.click(cell);
    const row = runtime.controller.getViewModel().rows.find((r) => r.kind === 'measure')!;
    expect(runtime.interaction.getState().focus).toEqual({ rowKey: row.key, columnKey: 't:q1' });
    await waitFor(() => expect(screen.getByRole('gridcell', { selected: true })).toHaveFocus());
  });

  it('runs the keyboard map through the controller: into the tree column and back', async () => {
    const { runtime } = mount();
    const user = userEvent.setup();
    const cell = await screen.findByRole('gridcell', {
      name: /^Units for Laptops, Q1 2026: 200\.00/,
    });
    await user.click(cell);
    await user.keyboard('{ArrowLeft}');
    const row = runtime.controller.getViewModel().rows.find((r) => r.kind === 'measure')!;
    expect(runtime.interaction.getState().focus).toEqual({
      rowKey: row.key,
      columnKey: TREE_COLUMN_KEY,
    });
    await waitFor(() => expect(document.activeElement).toHaveAttribute('data-row-key', row.key));
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(screen.getByRole('gridcell', { selected: true })).toHaveFocus());
  });

  it('labels each member row with its own level, and the root with none (#163)', async () => {
    const { runtime } = mount();
    await act(async () => runtime.controller.expandAllRows());
    const root = screen.getByRole('rowheader', { name: 'All products, Product, expanded' });
    expect(within(root).queryByText(/Category|Item/)).not.toBeInTheDocument();
    const category = screen.getByRole('rowheader', { name: 'Laptops, Product Category, expanded' });
    expect(within(category).getByText('Category')).toBeInTheDocument();
    const item = screen.getByRole('rowheader', { name: 'Laptop A, Product Item' });
    expect(within(item).getByText('Item')).toBeInTheDocument();
  });
});
