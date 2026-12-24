/**
 * A large worksheet for the browser tests: 50 categories of 40 items (2,000 leaves, about 4,000
 * rows when expanded) by 16 quarters. Built as plain columnar arrays, the shape of tech spec
 * §8.2, so the browser tests need no workspace package.
 */
export const LARGE_WORKSHEET = {
  id: '30',
  name: 'Large plan',
  rowDimensionIds: ['product'],
  slicerDimensionIds: [],
  measureIds: ['units', 'price'],
  horizon: { startPeriodId: 'q-2024-1', endPeriodId: 'q-2027-4' },
  defaultView: { rowDepths: { product: 2 }, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

const CATEGORIES = 50;
const ITEMS = 40;
const YEARS = [2024, 2025, 2026, 2027];

interface Row {
  id: string;
  parent: string | undefined;
  name: string;
  level: number;
  leaf: boolean;
}

function compact(rows: readonly Row[]) {
  const index = new Map(rows.map((row, i) => [row.id, i]));
  return {
    ids: rows.map((row) => row.id),
    codes: rows.map((row) => row.id.toUpperCase()),
    names: rows.map((row) => row.name),
    parentIndex: rows.map((row) => (row.parent === undefined ? -1 : (index.get(row.parent) ?? -1))),
    levelIndex: rows.map((row) => row.level),
    sortOrder: rows.map((_row, i) => i),
    isLeaf: rows.map((row) => row.leaf),
  };
}

const productRows: Row[] = [
  { id: 'p-all', parent: undefined, name: 'All products', level: 0, leaf: false },
];
for (let c = 1; c <= CATEGORIES; c += 1) {
  productRows.push({
    id: `p-c${c}`,
    parent: 'p-all',
    name: `Category ${c}`,
    level: 1,
    leaf: false,
  });
  for (let i = 1; i <= ITEMS; i += 1) {
    productRows.push({
      id: `p-c${c}-i${i}`,
      parent: `p-c${c}`,
      name: `Item ${c}-${i}`,
      level: 2,
      leaf: true,
    });
  }
}

const timeRows: Row[] = [
  { id: 't-all', parent: undefined, name: 'All time', level: 0, leaf: false },
];
for (const year of YEARS) {
  timeRows.push({ id: `y-${year}`, parent: 't-all', name: String(year), level: 1, leaf: false });
  for (let q = 1; q <= 4; q += 1) {
    timeRows.push({
      id: `q-${year}-${q}`,
      parent: `y-${year}`,
      name: `Q${q} ${year}`,
      level: 2,
      leaf: true,
    });
  }
}

const numberFormat = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
};

export const LARGE_MODEL = {
  modelVersion: 1,
  dimensions: [
    {
      id: 'product',
      code: 'PRODUCT',
      name: 'Product',
      kind: 'standard',
      levels: [
        { id: 'l-category', name: 'Category', depth: 0 },
        { id: 'l-item', name: 'Item', depth: 1 },
      ],
    },
    {
      id: 'time',
      code: 'TIME',
      name: 'Time',
      kind: 'time',
      levels: [
        { id: 'l-year', name: 'Year', depth: 0 },
        { id: 'l-quarter', name: 'Quarter', depth: 1 },
        { id: 'l-month', name: 'Month', depth: 2 },
        { id: 'l-week', name: 'Week', depth: 3 },
      ],
    },
  ],
  cubes: [{ id: 'demand', code: 'DEMAND', name: 'Demand', dimensionIds: ['product'] }],
  measures: [
    {
      id: 'units',
      code: 'UNITS',
      name: 'Units',
      cubeId: 'demand',
      displayOrder: 1,
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat,
    },
    {
      id: 'price',
      code: 'PRICE',
      name: 'Price',
      cubeId: 'demand',
      displayOrder: 2,
      aggregation: { default: 'sum' },
      editable: false,
      spreadFallback: 'equal',
      numberFormat: { ...numberFormat, decimals: 2, prefix: '$' },
    },
  ],
  timeConfiguration: null,
  scenarios: [{ id: 'plan', code: 'PLAN', name: 'Plan', isDefault: true, status: 'active' }],
};

export const LARGE_MEMBERS: Record<string, unknown> = {
  product: { modelVersion: 1, dimensionId: 'product', members: compact(productRows) },
  time: { modelVersion: 1, dimensionId: 'time', members: compact(timeRows) },
};

const leaves = CATEGORIES * ITEMS;

export const LARGE_INTERSECTIONS = {
  modelVersion: 1,
  cubeId: 'demand',
  dimensionIds: ['product'],
  intersections: {
    stride: 1,
    count: leaves,
    data: Buffer.from(
      new Uint8Array(Int32Array.from({ length: leaves }, (_v, i) => i).buffer),
    ).toString('base64'),
  },
};

interface CellQueryBody {
  rows: Array<{ members: Record<string, string> }>;
  measureIds: string[];
  periodIds: string[];
}

/** Units are the same for every row of a category; the price is read-only and has no value in 2027. */
export function answerLargeCells(query: CellQueryBody) {
  return {
    versions: { model: 1, scenario: 1 },
    values: query.rows.map((_row, r) =>
      query.measureIds.map((measureId) =>
        query.periodIds.map((periodId) =>
          measureId === 'price' && periodId.includes('2027')
            ? null
            : 1000 + r * 7 + periodId.length,
        ),
      ),
    ),
    meta: query.rows.map(() =>
      query.measureIds.map((measureId) =>
        measureId === 'price'
          ? { editable: false, reason: 'read_only_measure' }
          : { editable: true },
      ),
    ),
    lockedPeriods: [],
    cellFlags: query.rows.map(() => query.measureIds.map(() => query.periodIds.map(() => 0))),
  };
}
