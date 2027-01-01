import type { GroupRow, NodePath, ProjectedRowOfPath, TimeColumn } from '@demandpro/hierarchy';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { attributeSetup as setup } from '../attribute_test_support';
import type { AttributeWorksheetViewModel } from '../view_model';
import { WorksheetGrid, type GridCell, type GridLabels } from './worksheet_grid';

// jsdom has no layout; the virtualizer needs a size for the scroll element.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 280,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  });
  Element.prototype.getBoundingClientRect = () =>
    ({ width: 800, height: 280, top: 0, left: 0, right: 800, bottom: 280, x: 0, y: 0 }) as DOMRect;
});

const LABELS: GridLabels = {
  rowAttributes: setup().controller.getViewModel().rowAttributes,
  measureName: (id) => `Measure ${id}`,
  dimensionName: (id) => id,
  pathName: (path) => (path.length === 0 ? 'All' : path.map((step) => step.valueId).join(', ')),
  periodName: (column: TimeColumn) => column.periodId,
  nonDimensionedHint: (ids) => `Not broken down by ${ids.join(', ')}`,
};

const LOADED: GridCell = {
  text: '1,250',
  isNull: false,
  editable: true,
  reason: undefined,
  aggregate: false,
  locked: false,
  rejection: undefined,
  pending: false,
  flags: 0,
};

function view(
  model: AttributeWorksheetViewModel,
  props: Partial<Parameters<typeof WorksheetGrid>[0]> = {},
) {
  const handlers = {
    onViewportChange: vi.fn(),
    onToggleRow: vi.fn(),
    onTogglePeriod: vi.fn(),
    onSelectCell: vi.fn(),
  };
  const result = render(
    <TooltipProvider>
      <WorksheetGrid model={model} labels={LABELS} cellAt={() => LOADED} {...handlers} {...props} />
    </TooltipProvider>,
  );
  return { ...result, ...handlers };
}

function expanded() {
  const { controller } = setup();
  controller.expandAll();
  return controller.getViewModel();
}

describe('WorksheetGrid structure', () => {
  it('draws group rows with a chevron, the attribute badge and the spec accessible name', () => {
    view(setup().controller.getViewModel());
    const turin = screen.getByRole('rowheader', { name: 'Turin, server Family, collapsed' });
    expect(turin).toHaveAttribute('aria-expanded', 'false');
    expect(within(turin).getByRole('button', { name: 'Expand Turin' })).toBeInTheDocument();
    const badge = within(turin).getByText('Family');
    // The badge and the dimension rule use theme tokens, not colour values.
    expect(badge.className).toContain('text-dim-1');
    expect(turin.querySelector('[data-rule="1"]')?.className).toContain('bg-dim-1');
    expect(turin.querySelector('[data-rule="2"]')).toBeNull();
  });

  it('gives the All row no badge and no rule, and names it by its state', () => {
    view(setup().controller.getViewModel());
    const all = screen.getByRole('rowheader', { name: 'All, expanded' });
    expect(within(all).getByRole('button', { name: 'Collapse All' })).toBeInTheDocument();
    expect(all.querySelector('[data-rule]')).toBeNull();
    expect(within(all).queryByText('Family')).toBeNull();
  });

  it('draws a rule per level, coloured by dimension, down to the deepest row', () => {
    view(expanded());
    const region = screen.getAllByRole('rowheader', { name: /, site Region$/ })[0] as HTMLElement;
    // Family, Vendor and Server Type are the server dimension; Region is the site dimension.
    expect(
      [...region.querySelectorAll('[data-rule]')].map((rule) =>
        rule.className.includes('bg-dim-1') ? 1 : rule.className.includes('bg-dim-2') ? 2 : 0,
      ),
    ).toEqual([1, 1, 1, 2]);
    expect(within(region).getByText('Region').className).toContain('text-dim-2');
    // The innermost attribute has nothing to expand.
    expect(within(region).queryByRole('button')).toBeNull();
    expect(region).not.toHaveAttribute('aria-expanded');
  });

  it('puts the measures of a collapsed row right under it, with no extra All row', () => {
    view(setup().controller.getViewModel());
    const headers = screen.getAllByRole('rowheader').map((el) => el.textContent);
    expect(headers).toEqual([
      'All',
      'TurinFamily',
      'Measure units',
      'Measure capacity',
      'GenoaFamily',
      'Measure units',
      'Measure capacity',
    ]);
  });

  it('distinguishes measure rows from member rows and gives them no chevron', () => {
    const model = expanded();
    view(model);
    const measure = screen
      .getAllByRole('rowheader')
      .find((el) => el.textContent?.startsWith('Measure units')) as HTMLElement;
    expect(measure).toBeDefined();
    expect(measure.className).toContain('text-row-measure');
    expect(within(measure).queryByRole('button')).toBeNull();
  });

  it('shows a tooltip trigger on measure rows that ignore a dimension (D15)', () => {
    const base = setup().controller.getViewModel();
    const rows: ProjectedRowOfPath[] = [
      { kind: 'measure', key: 'm', path: [], measureId: 'asp', nonDimensioned: ['site'] },
    ];
    view({ ...base, rows });
    expect(screen.getByRole('img', { name: 'Not broken down by site' })).toBeInTheDocument();
  });

  it('draws one header cell per band cell with spans and toggles for expandable periods', () => {
    const model = expanded();
    view(model);
    const headers = screen.getAllByRole('columnheader');
    // The corner cell plus every visible header cell.
    expect(headers.length).toBeGreaterThan(2);
    expect(screen.getByRole('button', { name: 'Collapse 2025' })).toBeInTheDocument();
    const total = model.columns.find((c) => c.kind === 'total');
    if (total !== undefined) {
      expect(screen.queryByRole('button', { name: 'Expand Total' })).toBeNull();
    }
  });

  it('marks a closed-up period as collapsed and offers Expand', () => {
    const { controller } = setup();
    const model = controller.getViewModel();
    view(model);
    const collapsed = model.columns.find((c) => c.hasChildren && !c.expanded);
    expect(collapsed).toBeDefined();
    expect(screen.getAllByRole('button', { name: /^Expand / }).length).toBeGreaterThan(0);
  });
});

describe('WorksheetGrid cells', () => {
  it('shows the formatted value with an accessible name and read-only state', () => {
    const model = setup().controller.getViewModel();
    view(model, {
      cellAt: (_row, column) =>
        column.periodId === 'q1' ? { ...LOADED, editable: false, reason: 'Calculated' } : LOADED,
    });
    const readOnly = screen.getAllByRole('gridcell', { name: /, q1: 1,250, read-only$/ });
    expect(readOnly.length).toBeGreaterThan(0);
    expect(readOnly[0]).toHaveAttribute('aria-readonly', 'true');
    expect(readOnly[0]).toHaveAttribute('title', 'Calculated');
    expect(screen.getAllByRole('gridcell', { name: /editable$/ }).length).toBeGreaterThan(0);
  });

  it('shows null as the null display in muted text, distinct from zero', () => {
    const model = setup().controller.getViewModel();
    view(model, {
      cellAt: (_row, column) =>
        column.periodId === 'q1'
          ? { ...LOADED, text: '—', isNull: true }
          : { ...LOADED, text: '0' },
    });
    const dash = screen.getAllByText('—')[0] as HTMLElement;
    expect(dash.closest('[role="gridcell"]')?.className).toContain('text-muted-foreground');
    const zero = screen.getAllByText('0')[0] as HTMLElement;
    expect(zero.closest('[role="gridcell"]')?.className).not.toContain('text-muted-foreground');
  });

  it('shows a shimmer while a cell loads', () => {
    const model = setup().controller.getViewModel();
    view(model, { cellAt: () => undefined });
    const loading = screen.getAllByRole('gridcell', { busy: true });
    expect(loading.length).toBeGreaterThan(0);
    expect(loading[0]?.querySelector('[data-slot="skeleton"]')).not.toBeNull();
  });

  it('styles aggregate, locked and rejected cells with tokens and a non-colour signal', () => {
    const model = setup().controller.getViewModel();
    view(model, {
      cellAt: (_row, column) => {
        if (column.periodId === 'q1') return { ...LOADED, aggregate: true };
        return { ...LOADED, locked: true, rejection: 'Rejected: out of range' };
      },
    });
    expect(
      screen.getAllByRole('gridcell').some((c) => c.className.includes('bg-cell-aggregate')),
    ).toBe(true);
    expect(
      screen.getAllByRole('gridcell').some((c) => c.className.includes('bg-cell-locked')),
    ).toBe(true);
    const rejected = screen.getAllByTitle('Rejected: out of range');
    expect(rejected[0]?.className).toContain('border-destructive');
  });

  it('says Closed period on an editable cell of a closed period, and gives it no edit state (D13)', () => {
    const model = setup().controller.getViewModel();
    view(model, {
      cellAt: (_row, column) =>
        column.periodId === 'q1' ? { ...LOADED, locked: true } : { ...LOADED },
    });
    const locked = screen.getAllByRole('gridcell', { name: /, q1: 1,250, locked, read-only$/ });
    expect(locked[0]).toHaveAttribute('aria-readonly', 'true');
    expect(locked[0]).toHaveAttribute('title', 'Closed period');
    expect(locked[0]?.className).toContain('bg-cell-locked');
    const open = screen.getAllByRole('gridcell', { name: /, q2: 1,250, editable$/ });
    expect(open[0]).toHaveAttribute('aria-readonly', 'false');
    expect(open[0]).not.toHaveAttribute('title');
  });

  it('keeps the reason of a read-only measure on a cell of a closed period', () => {
    const model = setup().controller.getViewModel();
    view(model, {
      cellAt: () => ({ ...LOADED, editable: false, locked: true, reason: 'Calculated' }),
    });
    expect(screen.getAllByRole('gridcell')[0]).toHaveAttribute('title', 'Calculated');
  });

  it('puts a lock and the words closed period on the header of a closed period', () => {
    const model = setup().controller.getViewModel();
    view(model, { closedPeriodIds: new Set(['q1']) });
    const closed = screen.getAllByRole('columnheader', { name: /q1.*, closed period$/i });
    expect(closed[0]).toHaveAttribute('title', 'Closed period');
    expect(closed[0]?.querySelector('svg')).not.toBeNull();
    const headers = screen.getAllByRole('columnheader', { name: /q2/i });
    expect(headers[0]).not.toHaveAttribute('title');
  });

  it('marks the selected cell and reports clicks through onSelectCell', async () => {
    const model = setup().controller.getViewModel();
    const first = model.rows.find((r) => r.kind === 'measure') as ProjectedRowOfPath;
    const column = model.columns[0] as TimeColumn;
    const { onSelectCell, rerender } = view(model);
    const user = userEvent.setup();
    const cells = screen.getAllByRole('gridcell');
    await user.click(cells[0] as HTMLElement);
    expect(onSelectCell).toHaveBeenCalledWith({ rowKey: first.key, columnKey: column.key });
    rerender(
      <TooltipProvider>
        <WorksheetGrid
          model={model}
          labels={LABELS}
          cellAt={() => LOADED}
          selected={{ rowKey: first.key, columnKey: column.key }}
          onViewportChange={vi.fn()}
          onToggleRow={vi.fn()}
          onTogglePeriod={vi.fn()}
        />
      </TooltipProvider>,
    );
    const selected = screen.getAllByRole('gridcell', { selected: true });
    expect(selected).toHaveLength(1);
    expect(selected[0]).toHaveFocus();
    expect(selected[0]?.className).toContain('border-primary');
  });
});

describe('WorksheetGrid interactions', () => {
  it('forwards row and period toggles with their paths', async () => {
    const model = setup().controller.getViewModel();
    const { onToggleRow, onTogglePeriod } = view(model);
    const user = userEvent.setup();
    const turin = model.rows.find((r) => r.kind === 'group' && r.valueId === 'turin') as GroupRow;
    await user.click(screen.getByRole('button', { name: 'Expand Turin' }));
    expect(onToggleRow).toHaveBeenCalledWith(turin.path);
    expect(turin.path).toEqual([{ attributeId: 'family', valueId: 'turin' }]);
    const column = model.columns.find((c) => c.hasChildren && !c.expanded) as TimeColumn;
    await user.click(
      screen.getByRole('button', { name: `Expand ${column.periodId.toUpperCase()}` }),
    );
    expect(onTogglePeriod).toHaveBeenCalledWith(column.path);
  });

  it('forwards the toggle of an expanded period group with a rebuilt path', async () => {
    const { controller } = setup();
    controller.expandAll();
    const model = controller.getViewModel();
    const { onTogglePeriod } = view(model);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Collapse 2025' }));
    expect(onTogglePeriod).toHaveBeenCalledTimes(1);
    const [path] = onTogglePeriod.mock.calls[0] as [NodePath];
    expect(path[0]).toMatchObject({ dimensionId: 'time', memberId: 'y25' });
  });

  it('reports the visible range once the grid has a size, and again when the data size changes', () => {
    const model = setup().controller.getViewModel();
    const { onViewportChange } = view(model);
    expect(onViewportChange).toHaveBeenCalled();
    const [viewport] = onViewportChange.mock.calls[0] as [Record<string, number>];
    expect(viewport.firstRow).toBe(0);
    expect(viewport.firstColumn).toBe(0);
    expect(viewport.lastRow).toBeLessThan(model.rows.length);
  });

  it('puts every column header in a header row, one row per band', () => {
    const model = expanded();
    view(model);
    const headers = screen.getAllByRole('columnheader');
    expect(headers.length).toBeGreaterThan(1);
    for (const header of headers) {
      expect(header.parentElement).toHaveAttribute('role', 'row');
    }
    const headerRows = new Set(headers.map((header) => header.parentElement));
    expect(headerRows.size).toBe(model.bands.length);
    expect(screen.getByRole('columnheader', { name: 'Rows' }).parentElement).toHaveAttribute(
      'aria-rowindex',
      '1',
    );
  });

  it('renders nothing and reports no viewport for an empty view model', () => {
    const base = setup().controller.getViewModel();
    const { onViewportChange } = view({ ...base, rows: [], columns: [], bands: [] });
    expect(onViewportChange).not.toHaveBeenCalled();
    // The header row with the "Rows" heading is the only row left.
    expect(screen.getByRole('grid')).toHaveAttribute('aria-rowcount', '1');
    expect(screen.getAllByRole('row')).toHaveLength(1);
  });
});

describe('WorksheetGrid virtualization', () => {
  it('keeps only a window of a very large view model in the DOM', () => {
    const base = setup().controller.getViewModel();
    const template = base.rows.find((r) => r.kind === 'measure') as Extract<
      ProjectedRowOfPath,
      { kind: 'measure' }
    >;
    const rows: ProjectedRowOfPath[] = Array.from({ length: 50_000 }, (_, index) => ({
      ...template,
      key: `row-${index}`,
    }));
    const { onViewportChange } = view({ ...base, rows });
    const rendered = screen.getAllByRole('row').length;
    // 280 px of 28 px rows plus overscan.
    expect(rendered).toBeGreaterThan(8);
    expect(rendered).toBeLessThan(40);
    expect(screen.getByRole('grid')).toHaveAttribute(
      'aria-rowcount',
      String(50_000 + base.bands.length),
    );
    const [viewport] = onViewportChange.mock.calls.at(-1) as [Record<string, number>];
    expect(viewport.lastRow).toBeLessThan(40);
  });
});
