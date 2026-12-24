import { pathKey } from '@demandpro/hierarchy';
import { describe, expect, it, vi } from 'vitest';
import { createInteractionStore } from './interaction_store';
import { createMemoryStorage } from './storage';
import { OVERSCAN_COLUMNS, OVERSCAN_ROWS, VIEWPORT_DEBOUNCE_MS } from './worksheet_controller';
import { setup, setupSlicerSheet } from './test_support';

const labelOf = (model: ReturnType<ReturnType<typeof setup>['controller']['getViewModel']>) =>
  model.rows.map((row) => (row.kind === 'member' ? row.memberId : `measure:${row.measureId}`));

describe('WorksheetController view model', () => {
  it('projects rows and columns from the default view', () => {
    const { controller } = setup();
    const model = controller.getViewModel();
    expect(model.worksheetId).toBe('7');
    // Product depth 1: All is expanded to its children, which are terminal for location.
    expect(model.rows[0]).toMatchObject({ kind: 'member', dimensionId: 'product' });
    expect(model.columns.length).toBeGreaterThan(0);
    expect(model.bands.length).toBeGreaterThan(0);
    expect(model.filtered).toBe(false);
  });

  it('returns the identical object while nothing changed', () => {
    const { controller } = setup();
    expect(controller.getViewModel()).toBe(controller.getViewModel());
  });

  it('expands and collapses members by path, with outer-path overrides', () => {
    const { controller } = setup();
    const before = controller.getViewModel();
    const laptops = before.rows.find((r) => r.kind === 'member' && r.memberId === 'laptops');
    expect(laptops?.kind === 'member' && laptops.hasChildren).toBe(true);
    if (laptops?.kind !== 'member') throw new Error('laptops row expected');
    controller.toggleMember(laptops.path);
    const after = controller.getViewModel();
    expect(after).not.toBe(before);
    expect(labelOf(after)).toContain('a');
    controller.toggleMember(laptops.path);
    expect(labelOf(controller.getViewModel())).not.toContain('a');
  });

  it('changes depth, expands all and collapses all', () => {
    const { controller } = setup();
    const initial = controller.getViewModel().rows.length;
    controller.expandAll();
    const expanded = controller.getViewModel();
    expect(expanded.rows.length).toBeGreaterThan(initial);
    expect(expanded.columns.length).toBeGreaterThan(controller.getViewModel().bands.length);
    controller.collapseAll();
    expect(controller.getViewModel().rows.length).toBeLessThan(expanded.rows.length);
    controller.setRowDepth('product', 2);
    expect(labelOf(controller.getViewModel())).toContain('a');
  });

  it('expands and collapses periods', () => {
    const { controller } = setup();
    const periods = () => controller.getViewModel().columns.map((c) => c.periodId);
    expect(periods()).toContain('q1');
    expect(periods()).not.toContain('w1');
    const quarter = controller.getViewModel().columns.find((c) => c.periodId === 'q1');
    if (quarter === undefined) throw new Error('q1 expected');
    controller.togglePeriod(quarter.path);
    expect(periods()).toContain('w1');
    expect(periods()).not.toContain('q1');
    controller.togglePeriod(quarter.path);
    expect(periods()).toContain('q1');
    controller.setTimeDepth(3);
    expect(periods()).toContain('w3');
  });

  it('adds period total columns with the totals toggle', () => {
    const { controller } = setup();
    controller.setTimeDepth(3);
    const without = controller.getViewModel().columns.length;
    controller.setShowTotals(true);
    const model = controller.getViewModel();
    expect(model.showTotals).toBe(true);
    expect(model.columns.length).toBeGreaterThan(without);
    expect(model.columns.some((c) => c.kind === 'total')).toBe(true);
  });

  it('limits the rows to combinations that exist inside the slicers (D17)', () => {
    const { controller } = setupSlicerSheet();
    controller.setRowDepth('product', 3);
    expect(labelOf(controller.getViewModel())).toContain('b');
    // Laptop B is not planned at Site Z, the only site of West.
    controller.setSlicer('location', 'west');
    const west = labelOf(controller.getViewModel());
    expect(west).not.toContain('b');
    expect(west).toContain('a');
    expect(controller.getViewModel().slicers).toEqual({ location: 'west' });
    controller.setSlicer('location', undefined);
    expect(labelOf(controller.getViewModel())).toContain('b');
  });

  it('applies the scenario to the view model', () => {
    const { controller } = setup();
    controller.setScenario('5');
    expect(controller.getViewModel().scenarioId).toBe('5');
  });

  it('notifies subscribers of changes until they unsubscribe', () => {
    const { controller } = setup();
    const listener = vi.fn();
    const off = controller.subscribe(listener);
    controller.setShowTotals(true);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    controller.setShowTotals(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('shows a filter banner flag and hides non-matching rows', () => {
    const { controller, store } = setup();
    store.getState().setFilter('product', { text: 'desk' });
    const model = controller.getViewModel();
    expect(model.filtered).toBe(true);
    expect(labelOf(model)).toContain('desktops');
    expect(labelOf(model)).not.toContain('laptops');
  });
});

describe('WorksheetController search and reveal', () => {
  it('finds members and reveals their rows', () => {
    const { controller } = setup();
    const result = controller.search('laptop b');
    expect(result.matches.length).toBeGreaterThan(0);
    expect(controller.search('   ').matches).toEqual([]);
    const match = result.matches[0];
    if (match === undefined) throw new Error('a match is expected');
    const index = controller.reveal(match);
    expect(index).toBeGreaterThanOrEqual(0);
    const row = controller.getViewModel().rows[index];
    expect(row?.kind === 'member' && pathKey(row.path)).toBe(pathKey(match));
  });
});

describe('WorksheetController viewport', () => {
  it('requests the visible cells with overscan after a 30 ms debounce', () => {
    const { controller, scheduler } = setup();
    controller.expandAll();
    const requests: Array<{ rows: number; columns: number }> = [];
    controller.onCellRequest((request) =>
      requests.push({ rows: request.rows.length, columns: request.columns.length }),
    );
    const model = controller.getViewModel();

    controller.setViewport({ firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 1 });
    controller.setViewport({ firstRow: 0, lastRow: 2, firstColumn: 0, lastColumn: 1 });
    scheduler.advance(VIEWPORT_DEBOUNCE_MS - 1);
    expect(requests).toEqual([]);
    scheduler.advance(1);
    // One request for the latest viewport, extended by the overscan and clamped to the model.
    expect(requests).toEqual([
      {
        rows: Math.min(model.rows.length, 2 + OVERSCAN_ROWS + 1),
        columns: Math.min(model.columns.length, 1 + OVERSCAN_COLUMNS + 1),
      },
    ]);
  });

  it('requests again when the structure changes under a known viewport', () => {
    const { controller, scheduler } = setup();
    const requests: number[] = [];
    controller.onCellRequest((request) => requests.push(request.rows.length));
    controller.setViewport({ firstRow: 0, lastRow: 100, firstColumn: 0, lastColumn: 100 });
    scheduler.advance(VIEWPORT_DEBOUNCE_MS);
    controller.expandAll();
    scheduler.advance(VIEWPORT_DEBOUNCE_MS);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toBeGreaterThan(requests[0] as number);
  });

  it('does not request before a viewport is known, and stops after dispose', () => {
    const { controller, scheduler } = setup();
    const listener = vi.fn();
    controller.onCellRequest(listener);
    controller.expandAll();
    expect(scheduler.pending).toBe(0);
    controller.setViewport({ firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 1 });
    controller.dispose();
    scheduler.advance(1000);
    expect(listener).not.toHaveBeenCalled();
    controller.setViewport({ firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 1 });
    expect(scheduler.pending).toBe(0);
  });

  it('keeps persisted state between controllers', () => {
    const storage = createMemoryStorage();
    const first = setup(storage);
    first.controller.setShowTotals(true);
    first.controller.setRowDepth('product', 2);
    const second = setup(storage);
    expect(second.controller.getViewModel().showTotals).toBe(true);
    expect(labelOf(second.controller.getViewModel())).toContain('a');
  });
});

describe('framework independence', () => {
  it('imports no React and no grid library in the controller and view model', () => {
    const modules = import.meta.glob<string>(['./*.ts', '!./*.test.ts', '!./test_support.ts'], {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    expect(Object.keys(modules)).toContain('./worksheet_controller.ts');
    for (const [file, source] of Object.entries(modules)) {
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1] as string);
      for (const specifier of imports) {
        expect(specifier, `${file} imports ${specifier}`).not.toMatch(
          /^(react|react-dom|react-router|@tanstack|@glideapps|@revolist|glide|revo)/,
        );
      }
    }
  });
});

describe('WorksheetController filters and search matches', () => {
  it('sets and clears filters, dropping filters with no condition', () => {
    const { controller, store } = setup();
    controller.setFilter('product', { memberIds: ['laptops'] });
    expect(controller.getViewModel().filtered).toBe(true);
    expect(labelOf(controller.getViewModel())).not.toContain('desktops');
    controller.setFilter('product', { memberIds: [], text: ' ' });
    expect(store.getState().filters).toEqual({});
    expect(controller.getViewModel().filtered).toBe(false);

    controller.setFilter('product', { memberIds: ['laptops'] });
    controller.setFilter('location', { text: 'site' });
    controller.clearFilters();
    expect(store.getState().filters).toEqual({});
  });

  it('only counts filters on the row dimensions as filtering the view', () => {
    const { controller } = setupSlicerSheet();
    controller.setFilter('location', { text: 'site' });
    expect(controller.getViewModel().filtered).toBe(false);
  });

  it('searches within the filters', () => {
    const { controller } = setup();
    expect(controller.search('site x').matches).toHaveLength(3);
    controller.setFilter('product', { memberIds: ['desktops'] });
    expect(controller.search('site x').matches.map((path) => pathKey(path))).toEqual([
      'product:c/location:x',
    ]);
  });

  it('names a match with its outer members and ancestors, without the root', () => {
    const { controller } = setup();
    const [site] = controller.search('site y').matches;
    const [laptop] = controller.search('laptop a').matches;
    if (site === undefined || laptop === undefined) throw new Error('matches are expected');
    expect(controller.describeMatch(site)).toEqual({ name: 'Site Y', context: 'Laptop A › East' });
    expect(controller.describeMatch(laptop)).toEqual({ name: 'Laptop A', context: 'Laptops' });
  });

  it('goes to a match: reveals it and asks the grid to show, and maybe focus, its row', () => {
    const { controller, interaction } = setup();
    const [match] = controller.search('site z').matches;
    if (match === undefined) throw new Error('a match is expected');
    expect(controller.goToMatch(match, { focus: false })).toBe(true);
    const revealed = interaction.getState().revealed;
    expect(revealed).toMatchObject({ rowKey: pathKey(match), focus: false });
    expect(labelOf(controller.getViewModel())).toContain('z');

    // Asking again for the same row is a new request.
    controller.goToMatch(match, { focus: true });
    expect(interaction.getState().revealed).toMatchObject({ rowKey: pathKey(match), focus: true });
    expect(interaction.getState().revealed?.seq).toBe((revealed?.seq ?? 0) + 1);
  });

  it('reports a match whose row cannot show, such as one a newer filter hides', () => {
    const { controller, interaction } = setup();
    const [match] = controller.search('laptop a').matches;
    if (match === undefined) throw new Error('a match is expected');
    controller.setFilter('product', { memberIds: ['desktops'] });
    expect(controller.goToMatch(match, { focus: true })).toBe(false);
    expect(interaction.getState().revealed).toBeUndefined();
  });
});

describe('WorksheetController saved slicers', () => {
  it('reads a slicer member that is no longer in the dimension as All', () => {
    const { controller, store } = setupSlicerSheet();
    const all = controller.getViewModel().rows.length;
    store.getState().setSlicer('location', 'gone');
    const model = controller.getViewModel();
    expect(model.slicers).toEqual({});
    expect(model.rows).toHaveLength(all);
    expect(controller.search('laptop').matches.length).toBeGreaterThan(0);

    store.getState().setSlicer('location', 'x');
    expect(controller.getViewModel().slicers).toEqual({ location: 'x' });
  });
});

describe('interaction store', () => {
  it('reveals a row with a new request each time, and clears it', () => {
    const store = createInteractionStore();
    store.getState().revealRow('r1', false);
    expect(store.getState().revealed).toEqual({ rowKey: 'r1', focus: false, seq: 1 });
    store.getState().revealRow('r1', true);
    expect(store.getState().revealed).toEqual({ rowKey: 'r1', focus: true, seq: 2 });
    store.getState().clearRevealed();
    expect(store.getState().revealed).toBeUndefined();
  });

  it('tracks selection, focus and the edit in progress', () => {
    const store = createInteractionStore();
    const a = { rowKey: 'r1', columnKey: 'c1' };
    const b = { rowKey: 'r2', columnKey: 'c2' };
    store.getState().selectCell(a);
    expect(store.getState().selection).toEqual({ anchor: a, focus: a });
    store.getState().extendSelection(b);
    expect(store.getState().selection).toEqual({ anchor: a, focus: b });
    expect(store.getState().focus).toEqual(b);

    store.getState().startEdit(b, '12');
    store.getState().updateDraft('125');
    expect(store.getState().edit).toEqual({ cell: b, draft: '125', selectAll: false });
    store.getState().endEdit();
    expect(store.getState().edit).toBeUndefined();

    store.getState().updateDraft('ignored');
    expect(store.getState().edit).toBeUndefined();
    store.getState().startEdit(a, '1');
    store.getState().selectCell(b);
    expect(store.getState().edit).toBeUndefined();
    store.getState().clearSelection();
    expect(store.getState().selection).toBeUndefined();
  });

  it('extends from the cell itself when nothing is selected', () => {
    const store = createInteractionStore();
    const a = { rowKey: 'r1', columnKey: 'c1' };
    store.getState().extendSelection(a);
    expect(store.getState().selection).toEqual({ anchor: a, focus: a });
    store.getState().setFocus(undefined);
    expect(store.getState().focus).toBeUndefined();
  });
});

describe('WorksheetController toolbar commands', () => {
  const rowIds = (controller: ReturnType<typeof setup>['controller']) =>
    labelOf(controller.getViewModel());
  const periodIds = (controller: ReturnType<typeof setup>['controller']) =>
    controller.getViewModel().columns.map((column) => column.periodId);

  it('expands and collapses all rows without touching the time axis', () => {
    const { controller, store } = setup();
    const timeBefore = store.getState().timeExpansion;
    const columnsBefore = periodIds(controller);
    controller.expandAllRows();
    expect(rowIds(controller)).toContain('a');
    expect(store.getState().timeExpansion).toBe(timeBefore);
    expect(periodIds(controller)).toEqual(columnsBefore);
    controller.collapseAllRows();
    expect(rowIds(controller)).not.toContain('laptops');
    expect(store.getState().timeExpansion).toBe(timeBefore);
  });

  it('expands and collapses all periods without touching the rows', () => {
    const { controller, store } = setup();
    const rowsBefore = store.getState().rowExpansion;
    const rowIdsBefore = rowIds(controller);
    controller.expandAllColumns();
    expect(periodIds(controller)).toEqual(['w1', 'w2', 'w3', 'w4']);
    expect(store.getState().rowExpansion).toBe(rowsBefore);
    controller.collapseAllColumns();
    expect(periodIds(controller)).toEqual(['y25']);
    expect(controller.timeDepth()).toBe(0);
    expect(store.getState().rowExpansion).toBe(rowsBefore);
    expect(rowIds(controller)).toEqual(rowIdsBefore);
  });

  it('clears the overrides of the dimension whose depth changes, and only those (D4)', () => {
    const { controller, store } = setup();
    const laptops = controller
      .getViewModel()
      .rows.find((row) => row.kind === 'member' && row.memberId === 'laptops');
    if (laptops?.kind !== 'member') throw new Error('laptops row expected');
    controller.toggleMember(laptops.path);
    const quarter = controller.getViewModel().columns.find((c) => c.periodId === 'q1');
    if (quarter === undefined) throw new Error('q1 expected');
    controller.togglePeriod(quarter.path);
    expect(store.getState().rowExpansion.overrides.size).toBe(1);

    controller.setRowDepth('location', 2);
    // A location depth change keeps the product override.
    expect(store.getState().rowExpansion.overrides.size).toBe(1);
    controller.setRowDepth('product', 1);
    expect(store.getState().rowExpansion.overrides.size).toBe(0);
    expect(store.getState().timeExpansion.overrides.size).toBe(1);

    controller.setTimeDepth(1);
    expect(store.getState().timeExpansion.overrides.size).toBe(0);
  });

  it('reads the depths back as the selectors show them, clamped to the deepest level', () => {
    const { controller } = setup();
    // The default view: product depth 1, time depth 1 (years expanded into quarters).
    expect(controller.rowDepth('product')).toBe(1);
    expect(controller.timeDepth()).toBe(1);
    controller.setRowDepth('product', 2);
    controller.setTimeDepth(2);
    expect(controller.rowDepth('product')).toBe(2);
    expect(controller.timeDepth()).toBe(2);
    // Expand all sets a depth past the leaves; it reads as the deepest level.
    controller.expandAll();
    expect(controller.rowDepth('product')).toBe(2);
    expect(controller.rowDepth('location')).toBe(2);
    expect(controller.timeDepth()).toBe(2);
    expect(controller.rowDepth('unknown')).toBe(0);
  });
});
