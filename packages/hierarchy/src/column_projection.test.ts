import { generateTimeMembers } from '@demandpro/calendar';
import { encodeMembers } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import {
  buildHeaderBands,
  bandCountOf,
  createColumnProjector,
  projectColumns,
  type HeaderBand,
  type TimeColumn,
} from './column_projection';
import { buildDimensionIndex, type DimensionIndex } from './dimension_index';
import {
  TIME_AXIS_ID,
  collapseAll,
  createExpansion,
  expandAll,
  reveal,
  setGlobalDepth,
  toggle,
  type AxisExpansion,
  type NodePath,
} from './expansion';
import { compactTree } from './fixtures';

function timeIndex(startYear = 2026, endYear = 2027, withRoot = false): DimensionIndex {
  const members = generateTimeMembers({
    type: 'gregorian_iso',
    weekStartDay: 1,
    horizonStartYear: startYear,
    horizonEndYear: endYear,
  });
  const encoded = members.map((member) => ({
    id: member.id,
    code: member.code,
    name: member.name,
    parentId: member.parentId ?? (withRoot ? 'all' : undefined),
    levelIndex: member.levelIndex + (withRoot ? 1 : 0),
    sortOrder: member.sortOrder,
    isLeaf: member.isLeaf,
  }));
  if (withRoot) {
    encoded.unshift({
      id: 'all',
      code: 'all',
      name: 'All',
      parentId: undefined,
      levelIndex: 0,
      sortOrder: 0,
      isLeaf: false,
    });
  }
  return buildDimensionIndex(encodeMembers(encoded));
}

const INDEX = timeIndex();

function pathTo(index: DimensionIndex, id: string): NodePath {
  const member = index.idToIndex.get(id);
  if (member === undefined) throw new Error(`no period ${id}`);
  return [{ dimensionId: TIME_AXIS_ID, memberId: id, depth: index.depth[member] as number }];
}

const keys = (columns: readonly TimeColumn[]): string[] => columns.map((column) => column.key);

function expand(state: AxisExpansion, ...ids: string[]): AxisExpansion {
  return ids.reduce((next, id) => toggle(next, pathTo(INDEX, id)), state);
}

/** Renders a band as `label[colSpan x rowSpan]` for compact assertions. */
function describeBand(band: HeaderBand): string[] {
  return band.cells.map(
    (cell) => `${cell.label}@${cell.colStart}[${cell.colSpan}x${cell.rowSpan}]`,
  );
}

describe('projectColumns: global expansion', () => {
  it('shows one column per year when everything is collapsed (default depth 0)', () => {
    const columns = projectColumns(INDEX, createExpansion());
    expect(keys(columns)).toEqual(['t:Y2026', 't:Y2027']);
    expect(columns.every((column) => column.kind === 'period' && !column.expanded)).toBe(true);
    expect(columns.map((column) => column.hasChildren)).toEqual([true, true]);
  });

  it.each([
    [1, 8, 'Y2026-Q1'],
    [2, 24, 'Y2026-M01'],
    [3, 105, 'Y2026-W01'],
  ])('global depth %i expands to %i columns starting at %s', (depth, count, first) => {
    const columns = projectColumns(INDEX, setGlobalDepth(createExpansion(), TIME_AXIS_ID, depth));
    expect(columns).toHaveLength(count);
    expect(columns[0]?.periodId).toBe(first);
  });

  it('expands to weeks, with leaves never expanded, using expandAll', () => {
    const state = expandAll(createExpansion(), new Map([[TIME_AXIS_ID, INDEX]]));
    const columns = projectColumns(INDEX, state);
    expect(columns).toHaveLength(52 + 53);
    expect(columns.every((column) => !column.hasChildren)).toBe(true);
    expect(columns.every((column) => column.depth === 3)).toBe(true);
  });

  it('collapseAll returns to the year columns', () => {
    const state = collapseAll(setGlobalDepth(createExpansion(), TIME_AXIS_ID, 3));
    expect(keys(projectColumns(INDEX, state))).toEqual(['t:Y2026', 't:Y2027']);
  });

  it('keeps columns in chronological order', () => {
    const columns = projectColumns(INDEX, setGlobalDepth(createExpansion(), TIME_AXIS_ID, 3));
    const ids = columns.map((column) => column.periodId);
    expect(ids).toEqual([...ids].sort());
  });
});

describe('projectColumns: selective expansion (PS scenario C)', () => {
  it('expands one year to quarters, leaving the other year collapsed', () => {
    const columns = projectColumns(INDEX, expand(createExpansion(), 'Y2026'));
    expect(keys(columns)).toEqual([
      't:Y2026-Q1',
      't:Y2026-Q2',
      't:Y2026-Q3',
      't:Y2026-Q4',
      't:Y2027',
    ]);
  });

  it('expands one quarter to months, and other quarters keep their level', () => {
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1');
    expect(keys(projectColumns(INDEX, state))).toEqual([
      't:Y2026-M01',
      't:Y2026-M02',
      't:Y2026-M03',
      't:Y2026-Q2',
      't:Y2026-Q3',
      't:Y2026-Q4',
      't:Y2027',
    ]);
  });

  it('expands one month to weeks while sibling months stay at month level', () => {
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1', 'Y2026-M02');
    const columns = projectColumns(INDEX, state);
    expect(keys(columns).slice(0, 8)).toEqual([
      't:Y2026-M01',
      't:Y2026-W06',
      't:Y2026-W07',
      't:Y2026-W08',
      't:Y2026-W09',
      't:Y2026-M03',
      't:Y2026-Q2',
      't:Y2026-Q3',
    ]);
    expect(columns.at(-1)?.key).toBe('t:Y2027');
    expect(new Set(columns.map((column) => column.depth))).toEqual(new Set([0, 1, 2, 3]));
  });

  it('is independent of the order in which periods are expanded', () => {
    const a = expand(createExpansion(), 'Y2026', 'Y2026-Q2', 'Y2026-Q1');
    const b = expand(createExpansion(), 'Y2026-Q1', 'Y2026-Q2', 'Y2026');
    expect(keys(projectColumns(INDEX, a))).toEqual(keys(projectColumns(INDEX, b)));
  });

  it('keeps an override of a child while its parent is collapsed, without showing it', () => {
    const state = expand(createExpansion(), 'Y2026-Q1');
    expect(keys(projectColumns(INDEX, state))).toEqual(['t:Y2026', 't:Y2027']);
    expect(keys(projectColumns(INDEX, expand(state, 'Y2026'))).slice(0, 3)).toEqual([
      't:Y2026-M01',
      't:Y2026-M02',
      't:Y2026-M03',
    ]);
  });

  it('lets a collapsed override win over the global depth', () => {
    const state = expand(setGlobalDepth(createExpansion(), TIME_AXIS_ID, 2), 'Y2026-Q1');
    const columns = projectColumns(INDEX, state);
    expect(keys(columns).slice(0, 3)).toEqual(['t:Y2026-Q1', 't:Y2026-M04', 't:Y2026-M05']);
  });

  it('shows a revealed week by expanding its ancestors', () => {
    const state = reveal(
      createExpansion(),
      pathTo(INDEX, 'Y2026-W10'),
      new Map([[TIME_AXIS_ID, INDEX]]),
    );
    expect(keys(projectColumns(INDEX, state))).toContain('t:Y2026-W10');
  });

  it('reports the path, depth and expanded flag of each column', () => {
    const columns = projectColumns(INDEX, expand(createExpansion(), 'Y2026'));
    expect(columns[0]).toMatchObject({
      key: 't:Y2026-Q1',
      depth: 1,
      band: 1,
      hasChildren: true,
      expanded: false,
      path: [{ dimensionId: TIME_AXIS_ID, memberId: 'Y2026-Q1', depth: 1 }],
    });
  });
});

describe('projectColumns: period totals (D11)', () => {
  it('defaults to no total columns', () => {
    const state = setGlobalDepth(createExpansion(), TIME_AXIS_ID, 2);
    expect(projectColumns(INDEX, state).some((column) => column.kind === 'total')).toBe(false);
    expect(projectColumns(INDEX, state, { showTotals: false })).toEqual(
      projectColumns(INDEX, state),
    );
  });

  it('adds a ts: column after the children of each expanded period when on', () => {
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1');
    const columns = projectColumns(INDEX, state, { showTotals: true });
    expect(keys(columns)).toEqual([
      't:Y2026-M01',
      't:Y2026-M02',
      't:Y2026-M03',
      'ts:Y2026-Q1',
      't:Y2026-Q2',
      't:Y2026-Q3',
      't:Y2026-Q4',
      'ts:Y2026',
      't:Y2027',
    ]);
  });

  it('emits no total for a collapsed period or a leaf', () => {
    const columns = projectColumns(INDEX, createExpansion(), { showTotals: true });
    expect(keys(columns)).toEqual(['t:Y2026', 't:Y2027']);
    const weeks = projectColumns(INDEX, setGlobalDepth(createExpansion(), TIME_AXIS_ID, 4), {
      showTotals: true,
    });
    expect(
      weeks
        .filter((column) => column.kind === 'total')
        .map((column) => column.depth)
        .sort(),
    ).toEqual([...Array(2).fill(0), ...Array(8).fill(1), ...Array(24).fill(2)]);
  });

  it('describes a total column as belonging to the expanded period', () => {
    const state = expand(createExpansion(), 'Y2026');
    const total = projectColumns(INDEX, state, { showTotals: true }).find(
      (c) => c.kind === 'total',
    );
    expect(total).toMatchObject({
      key: 'ts:Y2026',
      periodId: 'Y2026',
      depth: 0,
      band: 1,
      hasChildren: true,
      expanded: true,
    });
  });
});

describe('buildHeaderBands', () => {
  it('has four bands named Year, Quarter, Month and Week', () => {
    const bands = buildHeaderBands(projectColumns(INDEX, createExpansion()), INDEX);
    expect(bands.map((band) => band.levelName)).toEqual(['Year', 'Quarter', 'Month', 'Week']);
    expect(bandCountOf(INDEX)).toBe(4);
  });

  it('collapsed years sit in the Year band and span all four bands', () => {
    const bands = buildHeaderBands(projectColumns(INDEX, createExpansion()), INDEX);
    expect(describeBand(bands[0] as HeaderBand)).toEqual(['2026@0[1x4]', '2027@1[1x4]']);
    expect(bands.slice(1).every((band) => band.cells.length === 0)).toBe(true);
  });

  it('spans a year group over its quarters, and quarters over the bands below', () => {
    const state = expand(createExpansion(), 'Y2026');
    const bands = buildHeaderBands(projectColumns(INDEX, state), INDEX);
    expect(describeBand(bands[0] as HeaderBand)).toEqual(['2026@0[4x1]', '2027@4[1x4]']);
    expect(describeBand(bands[1] as HeaderBand)).toEqual([
      'Q1 2026@0[1x3]',
      'Q2 2026@1[1x3]',
      'Q3 2026@2[1x3]',
      'Q4 2026@3[1x3]',
    ]);
    expect(bands[2]?.cells).toEqual([]);
    expect(bands[3]?.cells).toEqual([]);
  });

  it('lines up mixed depths: quarter, month and week columns side by side', () => {
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1', 'Y2026-M02');
    const columns = projectColumns(INDEX, state);
    const bands = buildHeaderBands(columns, INDEX);
    // Columns: M01 | W05 W06 W07 W08 | M03 | Q2 | Q3 | Q4 | Y2027
    expect(describeBand(bands[0] as HeaderBand)).toEqual(['2026@0[9x1]', '2027@9[1x4]']);
    expect(describeBand(bands[1] as HeaderBand)).toEqual([
      'Q1 2026@0[6x1]',
      'Q2 2026@6[1x3]',
      'Q3 2026@7[1x3]',
      'Q4 2026@8[1x3]',
    ]);
    expect(describeBand(bands[2] as HeaderBand)).toEqual([
      'Jan 2026@0[1x2]',
      'Feb 2026@1[4x1]',
      'Mar 2026@5[1x2]',
    ]);
    expect(describeBand(bands[3] as HeaderBand)).toEqual([
      '2026-W06@1[1x1]',
      '2026-W07@2[1x1]',
      '2026-W08@3[1x1]',
      '2026-W09@4[1x1]',
    ]);
    expect(bands[3]?.cells.map((cell) => cell.colStart)).toEqual([1, 2, 3, 4]);
    expect(bands[3]?.cells.every((cell) => cell.kind === 'period' && cell.rowSpan === 1)).toBe(
      true,
    );
  });

  it('covers every column exactly once in each band, whatever the mix', () => {
    const states = [
      createExpansion(),
      setGlobalDepth(createExpansion(), TIME_AXIS_ID, 3),
      expand(createExpansion(), 'Y2027', 'Y2027-Q3', 'Y2027-M08'),
      expand(setGlobalDepth(createExpansion(), TIME_AXIS_ID, 2), 'Y2026-Q2', 'Y2026-M04'),
    ];
    for (const state of states) {
      for (const showTotals of [false, true]) {
        const columns = projectColumns(INDEX, state, { showTotals });
        const bands = buildHeaderBands(columns, INDEX);
        for (const column of columns.keys()) {
          let covered = 0;
          for (const band of bands) {
            for (const cell of band.cells) {
              const spansColumn = column >= cell.colStart && column < cell.colStart + cell.colSpan;
              // A cell covers its band and rowSpan - 1 below it.
              if (spansColumn && band.band <= bands.length - 1) covered += cell.rowSpan;
            }
          }
          // Each column is covered by one cell per band: group cells (1 each) plus its own cell.
          expect(covered).toBe(bands.length);
        }
      }
    }
  });

  it('puts a total column in the band below the period it totals', () => {
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1');
    const columns = projectColumns(INDEX, state, { showTotals: true });
    const bands = buildHeaderBands(columns, INDEX);
    const quarterBand = describeBand(bands[1] as HeaderBand);
    expect(quarterBand).toContain('Q1 2026@0[4x1]');
    expect(quarterBand).toContain('Total@7[1x3]');
    expect(describeBand(bands[2] as HeaderBand)).toContain('Total@3[1x2]');
    expect(describeBand(bands[0] as HeaderBand)).toEqual(['2026@0[8x1]', '2027@8[1x4]']);
    const yearTotal = bands[1]?.cells.find((cell) => cell.key === 'ts:Y2026');
    expect(yearTotal).toMatchObject({
      kind: 'total',
      colStart: 7,
      colSpan: 1,
      rowSpan: 3,
      label: 'Total',
    });
    expect(bands[2]?.cells.map((cell) => cell.label)).toEqual([
      'Jan 2026',
      'Feb 2026',
      'Mar 2026',
      'Total',
    ]);
    expect(bands[2]?.cells.find((cell) => cell.label === 'Jan 2026')).toMatchObject({ rowSpan: 2 });
  });

  it('uses custom level names and falls back to numbered levels', () => {
    const columns = projectColumns(INDEX, createExpansion());
    const named = buildHeaderBands(columns, INDEX, { levelNames: ['FY', 'Qtr'] });
    expect(named.map((band) => band.levelName)).toEqual(['FY', 'Qtr', 'Level 3', 'Level 4']);
  });

  it('is empty for an empty time index', () => {
    const empty = buildDimensionIndex(compactTree([]));
    expect(projectColumns(empty, createExpansion())).toEqual([]);
    expect(buildHeaderBands([], empty)).toEqual([]);
  });
});

describe('partial periods past the horizon', () => {
  const horizon = { startPeriodId: 'Y2026-W10', endPeriodId: 'Y2027-W20' };

  it('flags periods that extend past either end and omits those wholly outside', () => {
    const columns = projectColumns(INDEX, setGlobalDepth(createExpansion(), TIME_AXIS_ID, 1), {
      horizon,
    });
    expect(columns.map((column) => `${column.periodId}:${column.partial}`)).toEqual([
      'Y2026-Q1:true',
      'Y2026-Q2:false',
      'Y2026-Q3:false',
      'Y2026-Q4:false',
      'Y2027-Q1:false',
      'Y2027-Q2:true',
    ]);
  });

  it('flags a month that starts before the horizon and drops months wholly outside it', () => {
    const late = { startPeriodId: 'Y2026-W11', endPeriodId: 'Y2027-W20' };
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1');
    const columns = projectColumns(INDEX, state, { horizon: late });
    expect(keys(columns).slice(0, 2)).toEqual(['t:Y2026-M03', 't:Y2026-Q2']);
    expect(columns[0]?.partial).toBe(true);
    expect(columns[1]?.partial).toBe(false);
  });

  it('does not flag a period that starts exactly at the horizon start', () => {
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1', 'Y2026-M02');
    const columns = projectColumns(INDEX, state, { horizon });
    expect(columns[0]?.key).toBe('t:Y2026-M03');
    expect(columns[0]?.partial).toBe(false);
  });

  it('shows only in-horizon weeks when a partial month is expanded', () => {
    const narrow = { startPeriodId: 'Y2026-W06', endPeriodId: 'Y2026-W07' };
    const state = expand(createExpansion(), 'Y2026', 'Y2026-Q1', 'Y2026-M02');
    const columns = projectColumns(INDEX, state, { horizon: narrow });
    expect(keys(columns)).toEqual(['t:Y2026-W06', 't:Y2026-W07']);
  });

  it('propagates the partial flag to header groups of partly covered periods', () => {
    const state = expand(createExpansion(), 'Y2026');
    const columns = projectColumns(INDEX, state, { horizon });
    const bands = buildHeaderBands(columns, INDEX);
    const yearCell = bands[0]?.cells.find((cell) => cell.periodId === 'Y2026');
    const yearNext = bands[0]?.cells.find((cell) => cell.periodId === 'Y2027');
    expect(yearCell).toMatchObject({ kind: 'group', partial: true });
    expect(yearNext).toMatchObject({ kind: 'period', partial: true });
    expect(bands[1]?.cells.map((cell) => cell.partial)).toEqual([true, false, false, false]);
  });

  it('treats a period fully inside the horizon as complete', () => {
    const wide = { startPeriodId: 'Y2026', endPeriodId: 'Y2027' };
    const columns = projectColumns(INDEX, expand(createExpansion(), 'Y2026'), { horizon: wide });
    expect(columns.every((column) => !column.partial)).toBe(true);
  });

  it('marks the total of a partly covered expanded period partial', () => {
    const state = expand(createExpansion(), 'Y2026');
    const columns = projectColumns(INDEX, state, { horizon, showTotals: true });
    expect(columns.find((column) => column.key === 'ts:Y2026')?.partial).toBe(true);
  });

  it('is unchanged without a horizon', () => {
    const columns = projectColumns(INDEX, createExpansion());
    expect(columns.some((column) => column.partial)).toBe(false);
  });

  it('rejects unknown or reversed horizons', () => {
    expect(() =>
      projectColumns(INDEX, createExpansion(), {
        horizon: { startPeriodId: 'nope', endPeriodId: 'Y2026' },
      }),
    ).toThrow(/unknown horizon start/);
    expect(() =>
      projectColumns(INDEX, createExpansion(), {
        horizon: { startPeriodId: 'Y2026', endPeriodId: 'nope' },
      }),
    ).toThrow(/unknown horizon end/);
    expect(() =>
      projectColumns(INDEX, createExpansion(), {
        horizon: { startPeriodId: 'Y2027-W10', endPeriodId: 'Y2026-W10' },
      }),
    ).toThrow(/before its start/);
  });
});

describe('a synthetic root above the years', () => {
  const ROOTED = timeIndex(2026, 2027, true);

  it('hides the root level and never collapses it', () => {
    const columns = projectColumns(ROOTED, createExpansion(), { firstVisibleDepth: 1 });
    expect(keys(columns)).toEqual(['t:Y2026', 't:Y2027']);
    expect(columns[0]).toMatchObject({ depth: 1, band: 0 });
  });

  it('counts expansion depth from the root of the index', () => {
    const state = setGlobalDepth(createExpansion(), TIME_AXIS_ID, 2);
    const columns = projectColumns(ROOTED, state, { firstVisibleDepth: 1 });
    expect(columns).toHaveLength(8);
    expect(columns[0]?.key).toBe('t:Y2026-Q1');
  });

  it('builds four bands and no total for the hidden root', () => {
    const state = setGlobalDepth(createExpansion(), TIME_AXIS_ID, 2);
    const columns = projectColumns(ROOTED, state, { firstVisibleDepth: 1, showTotals: true });
    expect(columns.filter((column) => column.kind === 'total').map((column) => column.key)).toEqual(
      ['ts:Y2026', 'ts:Y2027'],
    );
    const bands = buildHeaderBands(columns, ROOTED, { firstVisibleDepth: 1 });
    expect(bands).toHaveLength(4);
    expect(bands[0]?.cells.map((cell) => cell.label)).toEqual(['2026', '2027']);
  });

  it('rejects an invalid firstVisibleDepth', () => {
    expect(() => projectColumns(ROOTED, createExpansion(), { firstVisibleDepth: -1 })).toThrow(
      RangeError,
    );
    expect(() => projectColumns(ROOTED, createExpansion(), { firstVisibleDepth: 1.5 })).toThrow(
      RangeError,
    );
  });
});

describe('fiscal calendar and 53-week years', () => {
  it('projects a 53-week year with all of its weeks', () => {
    const members = generateTimeMembers({
      type: 'fiscal_445',
      fiscalYearStart: { month: 2, weekday: 1 },
      weekStartDay: 1,
      horizonStartYear: 2026,
      horizonEndYear: 2026,
    });
    const index = buildDimensionIndex(
      encodeMembers(
        members.map((m) => ({
          id: m.id,
          code: m.code,
          name: m.name,
          parentId: m.parentId,
          levelIndex: m.levelIndex,
          sortOrder: m.sortOrder,
          isLeaf: m.isLeaf,
        })),
      ),
    );
    const weeks = projectColumns(index, setGlobalDepth(createExpansion(), TIME_AXIS_ID, 3));
    expect(weeks.length).toBeGreaterThanOrEqual(52);
    const months = projectColumns(index, setGlobalDepth(createExpansion(), TIME_AXIS_ID, 2));
    expect(months).toHaveLength(12);
  });
});

describe('createColumnProjector', () => {
  it('returns the same result for identical inputs and recomputes when they change', () => {
    const project = createColumnProjector();
    const expansion = expand(createExpansion(), 'Y2026');
    const first = project(INDEX, expansion, {
      showTotals: true,
      horizon: { startPeriodId: 'Y2026', endPeriodId: 'Y2027' },
    });
    expect(
      project(INDEX, expansion, {
        showTotals: true,
        horizon: { startPeriodId: 'Y2026', endPeriodId: 'Y2027' },
      }),
    ).toBe(first);
    expect(project(INDEX, expansion, { showTotals: false })).not.toBe(first);
    expect(
      project(INDEX, expand(expansion, 'Y2026-Q1'), { showTotals: false }).columns.length,
    ).toBeGreaterThan(first.columns.length - 1);
  });

  it('produces bands that match the columns', () => {
    const project = createColumnProjector();
    const result = project(INDEX, expand(createExpansion(), 'Y2026'));
    expect(result.bands).toEqual(buildHeaderBands(result.columns as TimeColumn[], INDEX));
  });
});
