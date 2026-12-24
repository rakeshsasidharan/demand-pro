/**
 * Schema-valid API payloads for one small worksheet (Product × Time, one measure), shared by the
 * runtime and page tests. Plain data: no DOM, React or test-runner imports.
 */
import {
  encodeIntersections,
  encodeMembers,
  type CellQuery,
  type CellQueryResult,
  type IntersectionsResponse,
  type MembersResponse,
  type ModelResponse,
  type Worksheet,
} from '@demandpro/domain';

const spec = (
  rows: ReadonlyArray<
    readonly [id: string, parent: string | undefined, name: string, leaf: boolean]
  >,
  levels: Readonly<Record<string, number>>,
) =>
  encodeMembers(
    rows.map(([id, parentId, name, isLeaf], sortOrder) => ({
      id,
      code: id.toUpperCase(),
      name,
      parentId,
      levelIndex: levels[id] ?? 0,
      sortOrder,
      isLeaf,
    })),
  );

export const PRODUCT_ID = 'dim-product';
export const TIME_ID = 'dim-time';

export const MODEL: ModelResponse = {
  modelVersion: 4,
  dimensions: [
    {
      id: PRODUCT_ID,
      code: 'PRODUCT',
      name: 'Product',
      kind: 'standard',
      levels: [
        { id: 'lvl-cat', name: 'Category', depth: 0 },
        { id: 'lvl-item', name: 'Item', depth: 1 },
      ],
    },
    {
      id: TIME_ID,
      code: 'TIME',
      name: 'Time',
      kind: 'time',
      levels: [
        { id: 'lvl-year', name: 'Year', depth: 0 },
        { id: 'lvl-quarter', name: 'Quarter', depth: 1 },
        { id: 'lvl-month', name: 'Month', depth: 2 },
        { id: 'lvl-week', name: 'Week', depth: 3 },
      ],
    },
  ],
  cubes: [{ id: 'cube-demand', code: 'DEMAND', name: 'Demand', dimensionIds: [PRODUCT_ID] }],
  measures: [
    {
      id: 'm-units',
      code: 'UNITS',
      name: 'Units',
      cubeId: 'cube-demand',
      displayOrder: 1,
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat: {
        decimals: 0,
        thousandsSeparator: true,
        negativeStyle: 'minus',
        nullDisplay: 'n/a',
      },
    },
  ],
  timeConfiguration: null,
  scenarios: [
    { id: 's-plan', code: 'PLAN', name: 'Plan', isDefault: true, status: 'active' },
    { id: 's-old', code: 'OLD', name: 'Old', isDefault: false, status: 'archived' },
  ],
};

export const PRODUCT_MEMBERS: MembersResponse = {
  modelVersion: 4,
  dimensionId: PRODUCT_ID,
  members: spec(
    [
      ['p-all', undefined, 'All products', false],
      ['p-laptops', 'p-all', 'Laptops', false],
      ['p-a', 'p-laptops', 'Laptop A', true],
      ['p-b', 'p-laptops', 'Laptop B', true],
      ['p-desktops', 'p-all', 'Desktops', true],
    ],
    // The API numbers levels from 1 and gives the root 0 (tech spec §8.2).
    { 'p-all': 0, 'p-laptops': 1, 'p-a': 2, 'p-b': 2, 'p-desktops': 1 },
  ),
};

/** All → 2026 → Q1, Q2 (the quarters are leaves, which is enough for a small grid). */
export const TIME_MEMBERS: MembersResponse = {
  modelVersion: 4,
  dimensionId: TIME_ID,
  members: spec(
    [
      ['t-all', undefined, 'All time', false],
      ['y26', 't-all', '2026', false],
      ['q1', 'y26', 'Q1 2026', true],
      ['q2', 'y26', 'Q2 2026', true],
    ],
    { 't-all': 0, y26: 1, q1: 2, q2: 2 },
  ),
};

/** Leaf positions in Product order: Laptop A, Laptop B, Desktops. */
export const INTERSECTIONS: IntersectionsResponse = {
  modelVersion: 4,
  cubeId: 'cube-demand',
  dimensionIds: [PRODUCT_ID],
  intersections: encodeIntersections(new Int32Array([0, 1, 2]), 1),
};

export const WORKSHEET_FIXTURE: Worksheet = {
  id: '21',
  name: 'Unit plan',
  rowDimensionIds: [PRODUCT_ID],
  slicerDimensionIds: [],
  measureIds: ['m-units'],
  horizon: { startPeriodId: 'q1', endPeriodId: 'q2' },
  defaultView: { rowDepths: { [PRODUCT_ID]: 1 }, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

/** Answers a cell query: units are 100 × (row position + 1) × (period position + 1). */
export function answerCells(query: CellQuery): CellQueryResult {
  return {
    versions: { model: 4, scenario: 9 },
    values: query.rows.map((row, r) =>
      query.measureIds.map(() =>
        query.periodIds.map((periodId) =>
          row.members[PRODUCT_ID] === 'p-b' && periodId === 'q2'
            ? null
            : 100 * (r + 1) * (['q1', 'q2'].indexOf(periodId) + 2),
        ),
      ),
    ),
    meta: query.rows.map((row) =>
      query.measureIds.map(() =>
        row.members[PRODUCT_ID] === 'p-desktops'
          ? { editable: false, reason: 'level_not_editable' as const }
          : { editable: true },
      ),
    ),
    lockedPeriods: [],
    cellFlags: query.rows.map(() => query.measureIds.map(() => query.periodIds.map(() => 0))),
  };
}
