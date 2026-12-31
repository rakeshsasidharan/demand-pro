import { encodeIntersections, type AttributeWorksheet } from '@demandpro/domain';
import { buildAttributeDimensionIndex, type ProjectedRowOfPath } from '@demandpro/hierarchy';
import { describe, expect, it, vi } from 'vitest';
import { attributeSetup, ATTRIBUTE_WORKSHEET } from './attribute_test_support';
import { defaultAttributeViewState } from './attribute_view_state';
import { AttributeWorksheetController } from './attribute_worksheet_controller';
import { createAttributeWorksheetStore } from './attribute_worksheet_store';
import { createInteractionStore } from './interaction_store';
import { TIME } from './test_support';
import { attributeViewStateKey, createMemoryStorage } from './storage';
import { OVERSCAN_ROWS, VIEWPORT_DEBOUNCE_MS } from './attribute_worksheet_controller';

/** Each row as `indent label [attribute]` or `indent  measure`. */
function render(rows: readonly ProjectedRowOfPath[]): string[] {
  return rows.map((row) => {
    const indent = '  '.repeat(row.path.length);
    if (row.kind === 'measure') {
      return `${indent}  ${row.measureId}`;
    }
    return row.attributeName === undefined
      ? row.label
      : `${indent}${row.label} [${row.attributeName}]`;
  });
}

function groupRow(rows: readonly ProjectedRowOfPath[], label: string, level: number) {
  const row = rows.find(
    (candidate) =>
      candidate.kind === 'group' && candidate.label === label && candidate.level === level,
  );
  if (row?.kind !== 'group') throw new Error(`no group row ${label} at level ${String(level)}`);
  return row;
}

describe('AttributeWorksheetController view model', () => {
  it('groups the rows by the row attributes from the default view, measures under collapsed rows', () => {
    const { controller } = attributeSetup();
    const model = controller.getViewModel();
    expect(model.worksheetId).toBe('9');
    expect(model.rowAttributes.map((attribute) => attribute.name)).toEqual([
      'Family',
      'Vendor',
      'Server Type',
      'Region',
    ]);
    expect(render(model.rows)).toEqual([
      'All',
      '  Turin [Family]',
      '    units',
      '    capacity',
      '  Genoa [Family]',
      '    units',
      '    capacity',
    ]);
    expect(model.columns.length).toBeGreaterThan(0);
    expect(model.bands.length).toBeGreaterThan(0);
    expect(model.filtered).toBe(false);
  });

  it('returns the identical object while nothing changed', () => {
    const { controller } = attributeSetup();
    expect(controller.getViewModel()).toBe(controller.getViewModel());
  });

  it('expands one row by its path and leaves the same value under another parent alone', () => {
    const { controller } = attributeSetup();
    controller.setRowDepth(2);
    const turinAltos = groupRow(
      controller.getViewModel().rows.filter((row) => row.path[0]?.valueId === 'turin'),
      'Altos Computing',
      2,
    );
    controller.toggleRow(turinAltos.path);
    const rows = render(controller.getViewModel().rows);
    expect(rows).toContain('      T-1S-64C [Server Type]');
    // Altos under Genoa stays collapsed: its server type is not shown.
    expect(rows).not.toContain('      G-1S-64C [Server Type]');
    controller.toggleRow(turinAltos.path);
    expect(render(controller.getViewModel().rows)).not.toContain('      T-1S-64C [Server Type]');
  });

  it('marks measures whose cube lacks a row dimension, and hides them when the worksheet asks (D15)', () => {
    const { controller } = attributeSetup();
    const capacity = controller
      .getViewModel()
      .rows.find((row) => row.kind === 'measure' && row.measureId === 'capacity');
    expect(capacity?.kind === 'measure' && capacity.nonDimensioned).toEqual(['site']);
    const hidden = attributeSetup(createMemoryStorage(), {
      ...ATTRIBUTE_WORKSHEET,
      id: '10',
      hideNonDimensionedMeasures: true,
    });
    expect(
      hidden.controller
        .getViewModel()
        .rows.some((row) => row.kind === 'measure' && row.measureId === 'capacity'),
    ).toBe(false);
  });

  it('offers All and each row attribute as row depths, and clamps the depth (D4)', () => {
    const { controller, store } = attributeSetup();
    expect(controller.rowDepthOptions()).toEqual([
      { depth: 0, label: 'All' },
      { depth: 1, label: 'Family' },
      { depth: 2, label: 'Vendor' },
      { depth: 3, label: 'Server Type' },
      { depth: 4, label: 'Region' },
    ]);
    controller.setRowDepth(2);
    controller.toggleRow(groupRow(controller.getViewModel().rows, 'Turin', 1).path);
    expect(store.getState().rowExpansion.overrides.size).toBe(1);
    controller.setRowDepth(9);
    expect(controller.rowDepth()).toBe(4);
    expect(store.getState().rowExpansion.overrides.size).toBe(0);
  });

  it('expands and collapses every row, and leaves the time axis alone', () => {
    const { controller } = attributeSetup();
    const columns = controller.getViewModel().columns;
    controller.expandAllRows();
    const rows = render(controller.getViewModel().rows);
    expect(rows).toContain('        Americas [Region]');
    expect(rows).toContain('        EMEA [Region]');
    expect(controller.getViewModel().columns).toEqual(columns);
    controller.collapseAllRows();
    expect(render(controller.getViewModel().rows)).toEqual(['All', '  units', '  capacity']);
  });

  it('expands and collapses periods, and shows totals', () => {
    const { controller } = attributeSetup();
    const periods = () => controller.getViewModel().columns.map((column) => column.periodId);
    expect(periods()).toContain('q1');
    const quarter = controller.getViewModel().columns.find((column) => column.periodId === 'q1');
    if (quarter === undefined) throw new Error('q1 expected');
    controller.togglePeriod(quarter.path);
    expect(periods()).toContain('w1');
    controller.collapseAll();
    expect(controller.timeDepth()).toBe(0);
    expect(render(controller.getViewModel().rows)).toEqual(['All', '  units', '  capacity']);
    controller.expandAll();
    expect(controller.timeDepth()).toBe(TIME_LEVELS_BELOW_YEAR);
    controller.setShowTotals(true);
    expect(controller.getViewModel().columns.some((column) => column.kind === 'total')).toBe(true);
  });

  it('sorts sibling rows by label', () => {
    const { controller } = attributeSetup();
    controller.setSort('label');
    expect(
      render(controller.getViewModel().rows).filter((row) => row.includes('[Family]')),
    ).toEqual(['  Genoa [Family]', '  Turin [Family]']);
  });
});

/** Quarters and weeks below the years in the test calendar. */
const TIME_LEVELS_BELOW_YEAR = 2;

describe('row filter (§9.5)', () => {
  it('offers the main item and every attribute of each row dimension, values in sort order', () => {
    const { controller } = attributeSetup();
    const options = controller.filterAttributes();
    expect(options.map((option) => `${option.dimensionId}:${option.name}`)).toEqual([
      'server:Server Type',
      'server:Family',
      'server:Vendor',
      'site:Site',
      'site:Region',
    ]);
    expect(options[2]?.values.map((value) => value.label)).toEqual([
      'Altos Computing',
      'Beta Systems',
    ]);
    expect(options[0]?.mainItem).toBe(true);
  });

  it('keeps the intersections whose main items have a chosen value, also on attributes off the rows', () => {
    const { controller } = attributeSetup(createMemoryStorage(), {
      ...ATTRIBUTE_WORKSHEET,
      id: '11',
      rows: [{ dimensionId: 'server', attributeId: 'family' }],
    });
    controller.setFilterValues('vendor', ['beta']);
    const model = controller.getViewModel();
    expect(model.filtered).toBe(true);
    expect(render(model.rows).filter((row) => row.includes('[Family]'))).toEqual([
      '  Turin [Family]',
    ]);
    controller.setFilterValues('vendor', []);
    expect(controller.getViewModel().filtered).toBe(false);
    expect(controller.filter()).toBeUndefined();
  });

  it('keeps rows whose label or a descendant matches the text', () => {
    const { controller } = attributeSetup();
    controller.expandAllRows();
    controller.setFilterText('emea');
    expect(render(controller.getViewModel().rows).filter((row) => row.includes('['))).toEqual([
      '  Turin [Family]',
      '    Altos Computing [Vendor]',
      '      T-1S-64C [Server Type]',
      '        EMEA [Region]',
    ]);
    controller.setFilterText('  ');
    expect(controller.getViewModel().filtered).toBe(false);
  });

  it('combines text and values, and clears both', () => {
    const { controller } = attributeSetup();
    controller.setFilterValues('region', ['emea']);
    controller.setFilterText('turin');
    expect(controller.filter()?.text).toBe('turin');
    expect([...(controller.filter()?.values?.get('region') ?? [])]).toEqual(['emea']);
    controller.clearFilters();
    expect(controller.filter()).toBeUndefined();
  });
});

describe('search (§9.5)', () => {
  it('finds every path of a matching value, names it, and reveals it', () => {
    const { controller, interaction } = attributeSetup();
    const result = controller.search('altos');
    expect(result.truncated).toBe(false);
    expect(result.matches.map((path) => path.map((step) => step.valueId))).toEqual([
      ['turin', 'altos'],
      ['genoa', 'altos'],
    ]);
    const genoaAltos = result.matches[1];
    if (genoaAltos === undefined) throw new Error('second match expected');
    expect(controller.describeMatch(genoaAltos)).toEqual({
      name: 'Altos Computing',
      context: 'Genoa',
    });
    expect(controller.goToMatch(genoaAltos, { focus: true })).toBe(true);
    const row = controller
      .getViewModel()
      .rows.find((candidate) => candidate.key === interaction.getState().revealed?.rowKey);
    expect(row?.kind === 'group' && row.label).toBe('Altos Computing');
    expect(interaction.getState().focus?.rowKey).toBe(row?.key);
    controller.clearMatch();
    expect(interaction.getState().revealed).toBeUndefined();
  });

  it('limits the matches and searches only within the row filter', () => {
    const { controller } = attributeSetup();
    expect(controller.search('a', 1)).toMatchObject({ truncated: true });
    expect(controller.search('a', 1).matches).toHaveLength(1);
    controller.setFilterValues('family', ['genoa']);
    expect(controller.search('altos').matches.map((path) => path[0]?.valueId)).toEqual(['genoa']);
    expect(controller.search('   ').matches).toEqual([]);
  });
});

describe('cell requests', () => {
  it('asks for the viewport plus overscan after the debounce, and again after a toggle', () => {
    const { controller, scheduler } = attributeSetup();
    const listener = vi.fn();
    controller.onCellRequest(listener);
    controller.setViewport({ firstRow: 0, lastRow: 2, firstColumn: 0, lastColumn: 0 });
    expect(listener).not.toHaveBeenCalled();
    scheduler.advance(VIEWPORT_DEBOUNCE_MS);
    expect(listener).toHaveBeenCalledTimes(1);
    const request = listener.mock.calls[0]?.[0] as { rows: unknown[]; columns: unknown[] };
    expect(request.rows.length).toBe(
      Math.min(3 + OVERSCAN_ROWS, controller.getViewModel().rows.length),
    );
    controller.toggleRow(groupRow(controller.getViewModel().rows, 'Turin', 1).path);
    scheduler.advance(VIEWPORT_DEBOUNCE_MS);
    expect(listener).toHaveBeenCalledTimes(2);
    controller.dispose();
    controller.setViewport({ firstRow: 0, lastRow: 1, firstColumn: 0, lastColumn: 0 });
    scheduler.advance(VIEWPORT_DEBOUNCE_MS);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('persisted view state (D8)', () => {
  it('restores the expansion, filter and sort for the same row attributes', () => {
    const storage = createMemoryStorage();
    const first = attributeSetup(storage);
    first.controller.setRowDepth(2);
    first.controller.toggleRow(groupRow(first.controller.getViewModel().rows, 'Turin', 1).path);
    first.controller.setFilterValues('region', ['emea']);
    first.controller.setFilterText('alt');
    first.controller.setSort('label');
    first.controller.setScenario('2');
    const second = attributeSetup(storage);
    expect(second.controller.getViewModel().rows).toEqual(first.controller.getViewModel().rows);
    expect(second.store.getState().scenarioId).toBe('2');
    expect(second.store.getState().sort).toBe('label');
  });

  it('starts from the default view when the row attributes changed', () => {
    const storage = createMemoryStorage();
    const first = attributeSetup(storage);
    first.controller.expandAllRows();
    const reordered = attributeSetup(storage, {
      ...ATTRIBUTE_WORKSHEET,
      rows: [
        { dimensionId: 'server', attributeId: 'vendor' },
        { dimensionId: 'server', attributeId: 'family' },
      ],
    });
    expect(reordered.controller.rowDepth()).toBe(1);
  });

  it('falls back to the defaults on unreadable storage, and keeps working when storage throws', () => {
    const broken = createMemoryStorage({
      [attributeViewStateKey(ATTRIBUTE_WORKSHEET.id, ATTRIBUTE_WORKSHEET.rows)]: '{"version":2,',
    });
    const throwing = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
      removeItem: () => undefined,
    };
    const { controller } = attributeSetup(throwing);
    controller.expandAllRows();
    expect(controller.rowDepth()).toBe(4);
    const fresh = attributeSetup(broken);
    expect(fresh.controller.rowDepth()).toBe(1);
  });
});

/** A standard dimension with `items` main items and attributes of the given sizes. */
function scaleDimension(id: string, items: number, sizes: readonly number[]) {
  return buildAttributeDimensionIndex({
    dimensionId: id,
    mainItem: { attributeId: `${id}.main`, name: 'Item' },
    ids: Array.from({ length: items }, (_, at) => `${id}.i${String(at)}`),
    codes: Array.from({ length: items }, (_, at) => `C${String(at)}`),
    names: Array.from({ length: items }, (_, at) => `Item ${String(at)}`),
    sortOrder: Array.from({ length: items }, (_, at) => at),
    attributes: sizes.map((size, a) => ({
      id: `${id}.a${String(a)}`,
      code: `A${String(a)}`,
      name: `Attribute ${String(a)}`,
      // Coarse attributes group runs of items, the way families and vendors do.
      valueIndex: encodeIntersections(
        Int32Array.from({ length: items }, (_, item) => Math.floor((item * size) / items) % size),
        1,
      ).data,
      values: {
        ids: Array.from({ length: size }, (_, v) => `${id}.a${String(a)}.v${String(v)}`),
        codes: Array.from({ length: size }, (_, v) => `V${String(v)}`),
        descriptions: Array.from({ length: size }, (_, v) => `Value ${String(v)}`),
        sortOrder: Array.from({ length: size }, (_, v) => v),
      },
    })),
  });
}

describe('toggle at scale (tech spec §12, always on)', () => {
  it('repaints a toggle on 50k intersections with 10 row attributes within 100 ms', () => {
    const dimensions = new Map([
      ['p', scaleDimension('p', 5_000, [4, 12, 40, 120, 400, 1200, 2500])],
      ['l', scaleDimension('l', 10, [2, 5])],
    ]);
    const rows = [
      ['p', 'p.a0'],
      ['p', 'p.a1'],
      ['l', 'l.a0'],
      ['p', 'p.a2'],
      ['p', 'p.a3'],
      ['l', 'l.a1'],
      ['p', 'p.a4'],
      ['p', 'p.a5'],
      ['p', 'p.a6'],
      ['p', 'p.main'],
    ].map(([dimensionId, attributeId]) => ({
      dimensionId: dimensionId as string,
      attributeId: attributeId as string,
    }));
    const worksheet: AttributeWorksheet = {
      ...ATTRIBUTE_WORKSHEET,
      id: 'scale',
      rows,
      defaultView: { rowDepth: 10, timeDepth: 1 },
    };
    const positions = new Int32Array(100_000);
    for (let at = 0; at < 50_000; at += 1) {
      positions[at * 2] = Math.floor(at / 10);
      positions[at * 2 + 1] = at % 10;
    }
    const store = createAttributeWorksheetStore({
      worksheetId: worksheet.id,
      rows,
      defaults: defaultAttributeViewState(worksheet.defaultView, 1),
    });
    const controller = new AttributeWorksheetController({
      worksheet,
      store,
      interaction: createInteractionStore(),
      dimensions,
      timeIndex: TIME,
      cubes: [{ dimensionIds: ['p', 'l'], positions }],
      measures: Array.from({ length: 5 }, (_, at) => ({
        id: `m${String(at)}`,
        displayOrder: at,
        dimensionIds: ['p', 'l'],
      })),
    });
    const first = controller.getViewModel();
    expect(first.rows.length).toBeGreaterThan(100_000);
    const target = first.rows.find(
      (row) => row.kind === 'group' && row.level === 3 && row.hasChildren,
    );
    if (target?.kind !== 'group') throw new Error('expected an expandable group at level 3');
    // Best of 5 toggles: shared runners add one-sided noise, never speed.
    let fastest = Infinity;
    for (let run = 0; run < 5; run += 1) {
      const start = performance.now();
      controller.toggleRow(target.path);
      controller.getViewModel();
      fastest = Math.min(fastest, performance.now() - start);
    }
    expect(fastest).toBeLessThanOrEqual(100);
    controller.dispose();
  });
});
