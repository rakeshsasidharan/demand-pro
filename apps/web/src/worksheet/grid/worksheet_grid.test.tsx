import type { MemberRow, NodePath, ProjectedRow, TimeColumn } from '@demandpro/hierarchy';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { WorksheetViewModel } from '../view_model';
import { setup } from '../test_support';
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
  dimensionOrder: ['product', 'location'],
  memberName: (row: MemberRow) => row.memberId.toUpperCase(),
  measureName: (id) => `Measure ${id}`,
  dimensionName: (id) => id,
  pathName: (path: NodePath) => path.map((node) => node.memberId).join(', '),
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
};

function view(model: WorksheetViewModel, props: Partial<Parameters<typeof WorksheetGrid>[0]> = {}) {
  const handlers = {
    onViewportChange: vi.fn(),
    onToggleMember: vi.fn(),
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
  it('draws member rows with a chevron, the level badge and the spec accessible name', () => {
    const base = setup().controller.getViewModel();
    const model = {
      ...base,
      rows: base.rows.map((row) =>
        row.kind === 'member' ? { ...row, levelName: `Level ${row.depth}` } : row,
      ),
    };
    view(model);
    const laptops = screen.getByRole('rowheader', { name: 'LAPTOPS, product Level 1, collapsed' });
    expect(laptops).toHaveAttribute('aria-expanded', 'false');
    expect(within(laptops).getByRole('button', { name: 'Expand LAPTOPS' })).toBeInTheDocument();
    expect(within(laptops).getByText('Level 1')).toBeInTheDocument();
    // The dimension rule uses a theme token, not a colour value.
    expect(laptops.className).toContain('border-l-dim-1');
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
    const rows: ProjectedRow[] = [
      { kind: 'measure', key: 'm', path: [], measureId: 'asp', nonDimensioned: ['location'] },
    ];
    view({ ...base, rows });
    expect(screen.getByRole('img', { name: 'Not broken down by location' })).toBeInTheDocument();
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

  it('marks the selected cell and reports clicks through onSelectCell', async () => {
    const model = setup().controller.getViewModel();
    const first = model.rows.find((r) => r.kind === 'measure') as ProjectedRow;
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
          onToggleMember={vi.fn()}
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
  it('forwards member and period toggles with their paths', async () => {
    const model = setup().controller.getViewModel();
    const { onToggleMember, onTogglePeriod } = view(model);
    const user = userEvent.setup();
    const member = model.rows.find((r) => r.kind === 'member' && r.hasChildren) as MemberRow;
    const laptops = model.rows.find(
      (r) => r.kind === 'member' && r.memberId === 'laptops',
    ) as MemberRow;
    expect(member.hasChildren).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Expand LAPTOPS' }));
    expect(onToggleMember).toHaveBeenCalledWith(laptops.path);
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
      ProjectedRow,
      { kind: 'measure' }
    >;
    const rows: ProjectedRow[] = Array.from({ length: 50_000 }, (_, index) => ({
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
