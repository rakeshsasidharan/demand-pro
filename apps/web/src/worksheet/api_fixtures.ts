/**
 * Schema-valid attribute-format API payloads for one small worksheet (Product × Time, one
 * measure), shared by the runtime and page tests. Plain data: no DOM, React or test-runner
 * imports.
 */
import {
  encodeIntersections,
  encodeMembers,
  type AttributeCellQuery,
  type AttributeCellQueryResult,
  type AttributeIntersectionsResponse,
  type AttributeMembersPayload,
  type AttributeModelResponse,
  type AttributeWorksheet,
  type MembersResponse,
  type ModelResponse,
  type PathStep,
} from '@demandpro/domain';

export const PRODUCT_ID = 'dim-product';
export const TIME_ID = 'dim-time';
/** The Product dimension's Category attribute. */
export const CATEGORY_ID = 'a-category';
/** The attribute id that names Product's main item, the Item, in row paths. */
export const ITEM_ID = 'a-item';

export const MODEL: AttributeModelResponse = {
  format: 2,
  modelVersion: 4,
  dimensions: [
    { id: TIME_ID, code: 'TIME', name: 'Time', kind: 'time' },
    {
      id: PRODUCT_ID,
      code: 'PRODUCT',
      name: 'Product',
      kind: 'standard',
      mainItem: { attributeId: ITEM_ID, name: 'Item' },
      attributes: [
        { id: CATEGORY_ID, dimensionId: PRODUCT_ID, code: 'CATEGORY', name: 'Category' },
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
  timeConfiguration: {
    type: 'gregorian_iso',
    weekStartDay: 1,
    horizonStartYear: 2026,
    horizonEndYear: 2026,
  },
  scenarios: [
    { id: 's-plan', code: 'PLAN', name: 'Plan', isDefault: true, status: 'active' },
    { id: 's-old', code: 'OLD', name: 'Old', isDefault: false, status: 'archived' },
  ],
};

/**
 * The same model in the tree format, which the admin pages still read: Product with levels
 * Category and Item. Tree models are converted at deploy (D31), so the worksheet page never
 * opens one.
 */
export const TREE_MODEL: ModelResponse = {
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
  cubes: MODEL.cubes,
  measures: MODEL.measures,
  timeConfiguration: null,
  scenarios: MODEL.scenarios,
};

/** Laptop A and Laptop B are Laptops; Desktop D is the only Desktop. */
export const PRODUCT_MEMBERS: AttributeMembersPayload = {
  dimensionId: PRODUCT_ID,
  mainItem: { attributeId: ITEM_ID, name: 'Item' },
  ids: ['p-a', 'p-b', 'p-d'],
  codes: ['P-A', 'P-B', 'P-D'],
  names: ['Laptop A', 'Laptop B', 'Desktop D'],
  sortOrder: [0, 1, 2],
  attributes: [
    {
      id: CATEGORY_ID,
      code: 'CATEGORY',
      name: 'Category',
      valueIndex: encodeIntersections(new Int32Array([0, 0, 1]), 1).data,
      values: {
        ids: ['c-laptops', 'c-desktops'],
        codes: ['LAPTOPS', 'DESKTOPS'],
        descriptions: ['Laptops', 'Desktops'],
        sortOrder: [0, 1],
      },
    },
  ],
};

/** 2026 → Q1, Q2: the years are the roots, as the attribute model sends them (§8.2). */
export const TIME_MEMBERS: MembersResponse = {
  modelVersion: 4,
  dimensionId: TIME_ID,
  members: encodeMembers([
    { id: 'y26', code: 'Y26', name: '2026', levelIndex: 1, sortOrder: 0, isLeaf: false },
    {
      id: 'q1',
      code: 'Q1',
      name: 'Q1 2026',
      parentId: 'y26',
      levelIndex: 2,
      sortOrder: 1,
      isLeaf: true,
    },
    {
      id: 'q2',
      code: 'Q2',
      name: 'Q2 2026',
      parentId: 'y26',
      levelIndex: 2,
      sortOrder: 2,
      isLeaf: true,
    },
  ]),
};

/** Main item positions in Product's `ids` order: Laptop A, Laptop B, Desktop D. */
export const INTERSECTIONS: AttributeIntersectionsResponse = {
  modelVersion: 4,
  cubeId: 'cube-demand',
  dimensionIds: [PRODUCT_ID],
  intersections: encodeIntersections(new Int32Array([0, 1, 2]), 1),
};

/** Rows Category › Item; the categories show, collapsed, with their measures under them. */
export const WORKSHEET_FIXTURE: AttributeWorksheet = {
  id: '21',
  name: 'Unit plan',
  rows: [
    { dimensionId: PRODUCT_ID, attributeId: CATEGORY_ID },
    { dimensionId: PRODUCT_ID, attributeId: ITEM_ID },
  ],
  measureIds: ['m-units'],
  horizon: { startPeriodId: 'q1', endPeriodId: 'q2' },
  defaultView: { rowDepth: 1, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

/** The units of each row in Q1, by the last value of its path; `''` is the All row. */
const Q1_UNITS: Readonly<Record<string, number>> = {
  '': 600,
  'c-laptops': 300,
  'c-desktops': 400,
  'p-a': 100,
  'p-b': 200,
  'p-d': 400,
};

/** The last value of a row path, `''` for the All row. */
export function lastValueOf(path: readonly PathStep[]): string {
  return path.at(-1)?.valueId ?? '';
}

/**
 * Answers a cell query: Q2 is twice Q1, 2026 is three times Q1, and Laptop B has no Q2 value.
 * The Desktops row cannot be spread: its only item has no plan to spread by.
 */
export function answerCells(query: AttributeCellQuery): AttributeCellQueryResult {
  return {
    versions: { model: 4, scenario: 9 },
    values: query.rows.map((row) =>
      query.measureIds.map(() =>
        query.periodIds.map((periodId) => {
          const last = lastValueOf(row.path);
          if (last === 'p-b' && periodId === 'q2') {
            return null;
          }
          return (Q1_UNITS[last] ?? 0) * (['q1', 'q2', 'y26'].indexOf(periodId) + 1);
        }),
      ),
    ),
    meta: query.rows.map((row) =>
      query.measureIds.map(() =>
        lastValueOf(row.path) === 'c-desktops'
          ? { editable: false, reason: 'not_spreadable' as const }
          : { editable: true },
      ),
    ),
    lockedPeriods: [],
    cellFlags: query.rows.map(() => query.measureIds.map(() => query.periodIds.map(() => 0))),
  };
}
