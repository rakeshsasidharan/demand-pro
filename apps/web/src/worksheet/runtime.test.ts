import { encodeMembers } from '@demandpro/domain';
import { buildDimensionIndex } from '@demandpro/hierarchy';
import { describe, expect, it, vi } from 'vitest';
import {
  CATEGORY_ID,
  INTERSECTIONS,
  ITEM_ID,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_ID,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  answerCells,
} from './api_fixtures';
import {
  createWorksheetRuntime,
  firstVisibleTimeDepth,
  timeDepthOptions,
  worksheetDataNeeds,
} from './runtime';
import { attributeViewStateKey, createMemoryStorage } from './storage';
import { TIME } from './test_support';

function build(overrides: Partial<Parameters<typeof createWorksheetRuntime>[0]> = {}) {
  return createWorksheetRuntime({
    worksheet: WORKSHEET_FIXTURE,
    model: MODEL,
    members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
    time: TIME_MEMBERS,
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: {
      cellsQuery: vi.fn((query) => Promise.resolve(answerCells(query))),
      versions: vi.fn(() => Promise.resolve({ model: 4, scenario: 9 })),
    },
    storage: createMemoryStorage(),
    ...overrides,
  });
}

const storageKey = attributeViewStateKey(WORKSHEET_FIXTURE.id, WORKSHEET_FIXTURE.rows);

describe('worksheetDataNeeds', () => {
  it('lists the standard dimensions of the rows and cubes, the cubes of the measures, and time', () => {
    expect(worksheetDataNeeds(WORKSHEET_FIXTURE, MODEL)).toEqual({
      dimensionIds: [PRODUCT_ID],
      cubeIds: ['cube-demand'],
      timeId: TIME_ID,
    });
  });

  it('adds a cube dimension that is not a row, and has no time id without a time dimension', () => {
    const model = {
      ...MODEL,
      dimensions: MODEL.dimensions.filter((dimension) => dimension.kind !== 'time'),
      cubes: [{ ...MODEL.cubes[0]!, dimensionIds: [PRODUCT_ID, 'dim-location'] }],
    };
    expect(worksheetDataNeeds(WORKSHEET_FIXTURE, model)).toEqual({
      dimensionIds: [PRODUCT_ID, 'dim-location'],
      cubeIds: ['cube-demand'],
      timeId: undefined,
    });
  });
});

describe('time depths', () => {
  it('starts at the years, whether or not the tree has an All root above them', () => {
    const attributeTime = buildDimensionIndex(TIME_MEMBERS.members);
    expect(firstVisibleTimeDepth(attributeTime)).toBe(0);
    expect(timeDepthOptions(attributeTime)).toEqual([
      { depth: 0, label: 'Year' },
      { depth: 1, label: 'Quarter' },
    ]);
    // The test tree has a root All at level 0 above 2025.
    expect(firstVisibleTimeDepth(TIME)).toBe(1);
    expect(timeDepthOptions(TIME).map((option) => option.label)).toEqual([
      'Year',
      'Quarter',
      'Month',
    ]);
  });

  it('numbers the levels past the four the time dimension has', () => {
    const deep = buildDimensionIndex(
      encodeMembers(
        ['a', 'b', 'c', 'd', 'e'].map((id, at, all) => ({
          id,
          code: id.toUpperCase(),
          name: id,
          ...(at === 0 ? {} : { parentId: all[at - 1] }),
          levelIndex: at + 1,
          sortOrder: at,
          isLeaf: at === all.length - 1,
        })),
      ),
    );
    expect(timeDepthOptions(deep).map((option) => option.label)).toEqual([
      'Year',
      'Quarter',
      'Month',
      'Week',
      'Level 5',
    ]);
  });
});

describe('createWorksheetRuntime', () => {
  it('builds a controller whose rows and columns come from the loaded model', () => {
    const runtime = build();
    const model = runtime.controller.getViewModel();
    // All, then each category collapsed with its measure under it: no extra All row per group.
    expect(model.rows.map((row) => [row.kind, row.key])).toEqual([
      ['group', ''],
      ['group', `${CATEGORY_ID}:c-laptops`],
      ['measure', `${CATEGORY_ID}:c-laptops#m-units`],
      ['group', `${CATEGORY_ID}:c-desktops`],
      ['measure', `${CATEGORY_ID}:c-desktops#m-units`],
    ]);
    expect(model.rows[1]).toMatchObject({ label: 'Laptops', attributeName: 'Category' });
    expect(model.columns.map((column) => column.periodId)).toEqual(['q1', 'q2']);
    expect(model.rowAttributes.map((row) => row.name)).toEqual(['Category', 'Item']);
    expect(runtime.measures.get('m-units')).toMatchObject({
      name: 'Units',
      dimensionIds: [PRODUCT_ID],
    });
    expect(runtime.dimensionNames[PRODUCT_ID]).toBe('Product');
    runtime.dispose();
  });

  it('names each item row by the main item, and each group row by its attribute', () => {
    const runtime = build();
    runtime.controller.expandAllRows();
    const rows = runtime.controller.getViewModel().rows;
    const item = rows.find((row) => row.kind === 'group' && row.valueId === 'p-a');
    expect(item).toMatchObject({ label: 'Laptop A', attributeName: 'Item', level: 2 });
    expect(item?.path).toEqual([
      { attributeId: CATEGORY_ID, valueId: 'c-laptops' },
      { attributeId: ITEM_ID, valueId: 'p-a' },
    ]);
    runtime.dispose();
  });

  it('offers the toolbar its time depths, active scenarios and dimension names', () => {
    const runtime = build();
    expect(runtime.toolbar).toEqual({
      timeDepths: [
        { depth: 0, label: 'Year' },
        { depth: 1, label: 'Quarter' },
      ],
      scenarios: [{ id: 's-plan', name: 'Plan' }],
      dimensionNames: { [TIME_ID]: 'Time', [PRODUCT_ID]: 'Product' },
    });
    expect(runtime.controller.rowDepthOptions().map((option) => option.label)).toEqual([
      'All',
      'Category',
      'Item',
    ]);
    runtime.dispose();
  });

  it('picks the default active scenario, and keeps a stored one that is still active', () => {
    expect(build().store.getState().scenarioId).toBe('s-plan');
    const stored = createMemoryStorage();
    const first = build({ storage: stored });
    first.store.getState().setScenario('s-plan');
    expect(stored.getItem(storageKey)).toContain('s-plan');
    // An archived scenario in storage is replaced by the default.
    const archived = createMemoryStorage({
      [storageKey]: stored.getItem(storageKey)!.replace('s-plan', 's-old'),
    });
    expect(build({ storage: archived }).store.getState().scenarioId).toBe('s-plan');
  });

  it('fetches the cells of a viewport through the cache, by row path', async () => {
    vi.useFakeTimers();
    const cellsQuery = vi.fn((query) => Promise.resolve(answerCells(query)));
    const runtime = build({ fetcher: { cellsQuery, versions: vi.fn() } });
    runtime.controller.setViewport({ firstRow: 0, lastRow: 5, firstColumn: 0, lastColumn: 1 });
    await vi.advanceTimersByTimeAsync(50);
    expect(cellsQuery).toHaveBeenCalled();
    expect(cellsQuery.mock.calls[0]?.[0].rows).toEqual([
      { path: [{ attributeId: CATEGORY_ID, valueId: 'c-laptops' }] },
      { path: [{ attributeId: CATEGORY_ID, valueId: 'c-desktops' }] },
    ]);
    expect(runtime.cache.size).toBeGreaterThan(0);
    vi.useRealTimers();
    runtime.dispose();
  });

  it('has an editor only with an edit API', () => {
    expect(build().editor).toBeUndefined();
    const runtime = build({ editApi: { cellsEdit: vi.fn() } });
    expect(runtime.editor).toBeDefined();
    runtime.dispose();
  });
});
