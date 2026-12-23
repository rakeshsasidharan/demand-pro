import { describe, expect, it, vi } from 'vitest';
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
import { createWorksheetRuntime, toolbarOptions, worksheetDataNeeds } from './runtime';
import { LOCATION, PRODUCT, TIME } from './test_support';
import { createMemoryStorage, viewStateKey } from './storage';

function build(overrides: Partial<Parameters<typeof createWorksheetRuntime>[0]> = {}) {
  return createWorksheetRuntime({
    worksheet: WORKSHEET_FIXTURE,
    model: MODEL,
    members: new Map([
      [PRODUCT_ID, PRODUCT_MEMBERS],
      [TIME_ID, TIME_MEMBERS],
    ]),
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: {
      cellsQuery: vi.fn((query) => Promise.resolve(answerCells(query))),
      versions: vi.fn(() => Promise.resolve({ model: 4, scenario: 9 })),
    },
    storage: createMemoryStorage(),
    ...overrides,
  });
}

describe('worksheetDataNeeds', () => {
  it('lists the dimensions of the worksheet and its cubes plus time, and the cubes of its measures', () => {
    const needs = worksheetDataNeeds(WORKSHEET_FIXTURE, MODEL);
    expect(needs.dimensionIds.sort()).toEqual([PRODUCT_ID, TIME_ID]);
    expect(needs.cubeIds).toEqual(['cube-demand']);
  });
});

describe('createWorksheetRuntime', () => {
  it('builds a controller whose rows and columns come from the loaded model', () => {
    const runtime = build();
    const model = runtime.controller.getViewModel();
    expect(model.rows[0]).toMatchObject({
      kind: 'member',
      memberId: 'p-all',
      levelName: 'Category',
    });
    expect(model.rows.some((row) => row.kind === 'measure')).toBe(true);
    expect(model.columns.map((column) => column.periodId)).toEqual(['q1', 'q2']);
    expect(runtime.measures.get('m-units')?.name).toBe('Units');
    expect(runtime.dimensionNames[PRODUCT_ID]).toBe('Product');
    runtime.dispose();
  });

  it('picks the default active scenario, and keeps a stored one that is still active', () => {
    expect(build().store.getState().scenarioId).toBe('s-plan');
    const stored = createMemoryStorage();
    const first = build({ storage: stored });
    first.store.getState().setScenario('s-plan');
    expect(stored.getItem(viewStateKey(WORKSHEET_FIXTURE.id))).toContain('s-plan');
    // An archived scenario in storage is replaced by the default.
    const archived = createMemoryStorage({
      [viewStateKey(WORKSHEET_FIXTURE.id)]: stored
        .getItem(viewStateKey(WORKSHEET_FIXTURE.id))!
        .replace('s-plan', 's-old'),
    });
    expect(build({ storage: archived }).store.getState().scenarioId).toBe('s-plan');
  });

  it('fetches the cells of a viewport through the cache', async () => {
    vi.useFakeTimers();
    const cellsQuery = vi.fn((query) => Promise.resolve(answerCells(query)));
    const runtime = build({ fetcher: { cellsQuery, versions: vi.fn() } });
    runtime.controller.setViewport({ firstRow: 0, lastRow: 5, firstColumn: 0, lastColumn: 1 });
    await vi.advanceTimersByTimeAsync(50);
    expect(cellsQuery).toHaveBeenCalled();
    expect(runtime.cache.size).toBeGreaterThan(0);
    vi.useRealTimers();
    runtime.dispose();
  });

  it('refuses a model without a time dimension or without its members', () => {
    expect(() =>
      build({ model: { ...MODEL, dimensions: MODEL.dimensions.filter((d) => d.kind !== 'time') } }),
    ).toThrow('time dimension');
    expect(() => build({ members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]) })).toThrow('members');
  });
});

describe('toolbarOptions', () => {
  it('offers a depth per row level and per time level below the hidden root', () => {
    const runtime = build();
    expect(runtime.toolbar.rowDepths).toEqual([
      {
        dimensionId: PRODUCT_ID,
        name: 'Product',
        options: [
          { depth: 0, label: 'All products' },
          { depth: 1, label: 'Category' },
          { depth: 2, label: 'Item' },
        ],
      },
    ]);
    // The fixture's time tree stops at quarters: All → 2026 → Q1, Q2.
    expect(runtime.toolbar.timeDepths).toEqual([
      { depth: 0, label: 'Year' },
      { depth: 1, label: 'Quarter' },
    ]);
    expect(runtime.toolbar.slicers).toEqual([]);
    runtime.dispose();
  });

  it('lists only the active scenarios', () => {
    const runtime = build();
    expect(runtime.toolbar.scenarios).toEqual([{ id: 's-plan', name: 'Plan' }]);
    runtime.dispose();
  });

  it('lists the members of each slicer below its root, with All as the default choice', () => {
    const model = {
      ...MODEL,
      dimensions: [
        ...MODEL.dimensions,
        {
          id: 'location',
          code: 'LOCATION',
          name: 'Location',
          kind: 'standard' as const,
          levels: [
            { id: 'lvl-region', name: 'Region', depth: 0 },
            { id: 'lvl-site', name: 'Site', depth: 1 },
          ],
        },
      ],
    };
    const options = toolbarOptions(
      { ...WORKSHEET_FIXTURE, rowDimensionIds: ['product'], slicerDimensionIds: ['location'] },
      model,
      new Map([
        ['product', PRODUCT],
        ['location', LOCATION],
      ]),
      TIME,
    );
    expect(options.slicers).toEqual([
      {
        dimensionId: 'location',
        name: 'Location',
        allLabel: 'All locations',
        members: [
          { id: 'east', name: 'East', depth: 0 },
          { id: 'x', name: 'Site X', depth: 1 },
          { id: 'y', name: 'Site Y', depth: 1 },
          { id: 'west', name: 'West', depth: 0 },
          { id: 'z', name: 'Site Z', depth: 1 },
        ],
      },
    ]);
    // A dimension the model does not describe falls back to numbered levels.
    expect(options.rowDepths[0]?.options).toEqual([
      { depth: 0, label: 'All products' },
      { depth: 1, label: 'Level 1' },
      { depth: 2, label: 'Level 2' },
    ]);
    expect(options.rowDepths[0]?.name).toBe('product');
    expect(options.timeDepths.map((option) => option.label)).toEqual(['Year', 'Quarter', 'Month']);
  });
});
