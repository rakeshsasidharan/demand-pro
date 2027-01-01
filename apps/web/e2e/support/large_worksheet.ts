/**
 * A large attribute-format worksheet for the browser tests: rows Category › Item, 50 categories
 * of 40 items (2,000 items, about 6,000 rows when expanded) by 16 quarters. Built as plain
 * columnar arrays, the shape of tech spec §8.2, so the browser tests need no workspace package.
 */
export const LARGE_WORKSHEET = {
  id: '30',
  name: 'Large plan',
  rows: [
    { dimensionId: 'product', attributeId: 'a-category' },
    { dimensionId: 'product', attributeId: 'a-item' },
  ],
  measureIds: ['units', 'price'],
  horizon: { startPeriodId: 'q-2024-1', endPeriodId: 'q-2027-4' },
  defaultView: { rowDepth: 2, timeDepth: 1 },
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

interface Item {
  id: string;
  name: string;
  /** The position of its category in the Category value list. */
  category: number;
}

const items: Item[] = [];
for (let c = 1; c <= CATEGORIES; c += 1) {
  for (let i = 1; i <= ITEMS; i += 1) {
    items.push({ id: `p-c${c}-i${i}`, name: `Item ${c}-${i}`, category: c - 1 });
  }
}

/** Years are the roots of the time tree on the attribute model (§8.2). */
const timeRows: Row[] = [];
for (const year of YEARS) {
  timeRows.push({ id: `y-${year}`, parent: undefined, name: String(year), level: 1, leaf: false });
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

/** Int32 values, little-endian, in base64: the compact encoding of §8.2. */
function int32Base64(values: readonly number[]): string {
  return Buffer.from(new Uint8Array(Int32Array.from(values).buffer)).toString('base64');
}

const numberFormat = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
};

/**
 * Six more Product attributes for the ten-attribute worksheet: each item's value is its position
 * modulo the number of values, so the groups nest without forming a tree.
 */
const EXTRA_ATTRIBUTES = [
  { id: 'a-family', code: 'FAMILY', name: 'Family', values: 4 },
  { id: 'a-line', code: 'LINE', name: 'Line', values: 6 },
  { id: 'a-brand', code: 'BRAND', name: 'Brand', values: 8 },
  { id: 'a-segment', code: 'SEGMENT', name: 'Segment', values: 5 },
  { id: 'a-pack', code: 'PACK', name: 'Pack', values: 3 },
  { id: 'a-tier', code: 'TIER', name: 'Tier', values: 2 },
] as const;

export const LARGE_MODEL = {
  format: 2,
  modelVersion: 1,
  dimensions: [
    { id: 'time', code: 'TIME', name: 'Time', kind: 'time' },
    {
      id: 'product',
      code: 'PRODUCT',
      name: 'Product',
      kind: 'standard',
      mainItem: { attributeId: 'a-item', name: 'Item' },
      attributes: [
        { id: 'a-category', dimensionId: 'product', code: 'CATEGORY', name: 'Category' },
        ...EXTRA_ATTRIBUTES.map((attribute) => ({
          id: attribute.id,
          dimensionId: 'product',
          code: attribute.code,
          name: attribute.name,
        })),
      ],
    },
    {
      id: 'location',
      code: 'LOCATION',
      name: 'Location',
      kind: 'standard',
      mainItem: { attributeId: 'a-site', name: 'Site' },
      attributes: [{ id: 'a-region', dimensionId: 'location', code: 'REGION', name: 'Region' }],
    },
    {
      id: 'channel',
      code: 'CHANNEL',
      name: 'Channel',
      kind: 'standard',
      mainItem: { attributeId: 'a-channel', name: 'Channel' },
      attributes: [],
    },
  ],
  cubes: [
    { id: 'demand', code: 'DEMAND', name: 'Demand', dimensionIds: ['product'] },
    {
      id: 'regional',
      code: 'REGIONAL',
      name: 'Regional demand',
      dimensionIds: ['product', 'location', 'channel'],
    },
    { id: 'wide', code: 'WIDE', name: 'Wide demand', dimensionIds: ['product', 'location'] },
  ],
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
    {
      id: 'w-units',
      code: 'W-UNITS',
      name: 'Wide units',
      cubeId: 'wide',
      displayOrder: 4,
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat,
    },
    {
      id: 'w-forecast',
      code: 'W-FORECAST',
      name: 'Wide forecast',
      cubeId: 'wide',
      displayOrder: 5,
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat,
    },
    {
      id: 'r-units',
      code: 'R-UNITS',
      name: 'Regional units',
      cubeId: 'regional',
      displayOrder: 3,
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat,
    },
  ],
  timeConfiguration: {
    type: 'gregorian_iso',
    weekStartDay: 1,
    horizonStartYear: 2024,
    horizonEndYear: 2027,
  },
  scenarios: [{ id: 'plan', code: 'PLAN', name: 'Plan', isDefault: true, status: 'active' }],
};

const categoryIds = Array.from({ length: CATEGORIES }, (_v, c) => `c${c + 1}`);

export const LARGE_MEMBERS: Record<string, unknown> = {
  product: {
    dimensionId: 'product',
    mainItem: { attributeId: 'a-item', name: 'Item' },
    ids: items.map((item) => item.id),
    codes: items.map((item) => item.id.toUpperCase()),
    names: items.map((item) => item.name),
    sortOrder: items.map((_item, i) => i),
    attributes: [
      {
        id: 'a-category',
        code: 'CATEGORY',
        name: 'Category',
        valueIndex: int32Base64(items.map((item) => item.category)),
        values: {
          ids: categoryIds,
          codes: categoryIds.map((id) => id.toUpperCase()),
          descriptions: categoryIds.map((_id, c) => `Category ${c + 1}`),
          sortOrder: categoryIds.map((_id, c) => c),
        },
      },
      ...EXTRA_ATTRIBUTES.map((attribute) => {
        const ids = Array.from({ length: attribute.values }, (_v, v) => `${attribute.id}-${v + 1}`);
        return {
          id: attribute.id,
          code: attribute.code,
          name: attribute.name,
          valueIndex: int32Base64(items.map((_item, at) => at % attribute.values)),
          values: {
            ids,
            codes: ids.map((id) => id.toUpperCase()),
            descriptions: ids.map((_id, v) => `${attribute.name} ${v + 1}`),
            sortOrder: ids.map((_id, v) => v),
          },
        };
      }),
    ],
  },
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
    data: int32Base64(Array.from({ length: leaves }, (_v, i) => i)),
  },
};

interface CellQueryBody {
  rows: Array<{ path: Array<{ attributeId: string; valueId: string }> }>;
  measureIds: string[];
  periodIds: string[];
}

/** The one period the fake backend reports as fully closed (D13): the second quarter of 2024. */
export const CLOSED_PERIOD_ID = 'q-2024-2';

/** Values depend on the row's place in the query; the price is read-only and has no value in 2027. */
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
    lockedPeriods: query.periodIds.filter((periodId) => periodId === CLOSED_PERIOD_ID),
    cellFlags: query.rows.map(() => query.measureIds.map(() => query.periodIds.map(() => 0))),
  };
}

/**
 * Worksheets whose rows are grouped by attributes of two and of three dimensions (D28): Category,
 * then Region (and then Channel). Regional units are by product, location and channel; the
 * price is by product only, so it ignores the location and channel rows (D15).
 */
export const TWO_DIMENSION_WORKSHEET = {
  id: '31',
  name: 'Regional plan',
  rows: [
    { dimensionId: 'product', attributeId: 'a-category' },
    { dimensionId: 'location', attributeId: 'a-region' },
  ],
  measureIds: ['r-units', 'price'],
  horizon: { startPeriodId: 'q-2024-1', endPeriodId: 'q-2027-4' },
  defaultView: { rowDepth: 1, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

export const THREE_DIMENSION_WORKSHEET = {
  ...TWO_DIMENSION_WORKSHEET,
  id: '32',
  name: 'Channel plan',
  rows: [...TWO_DIMENSION_WORKSHEET.rows, { dimensionId: 'channel', attributeId: 'a-channel' }],
};

const SITES = [
  { id: 's1', name: 'Oslo', region: 0 },
  { id: 's2', name: 'Bergen', region: 0 },
  { id: 's3', name: 'Madrid', region: 1 },
  { id: 's4', name: 'Seville', region: 1 },
];
const CHANNELS = [
  { id: 'retail', name: 'Retail' },
  { id: 'online', name: 'Online' },
];
/** The regional cube covers the first two categories only. */
const REGIONAL_ITEMS = 2 * ITEMS;

LARGE_MEMBERS['location'] = {
  dimensionId: 'location',
  mainItem: { attributeId: 'a-site', name: 'Site' },
  ids: SITES.map((site) => site.id),
  codes: SITES.map((site) => site.id.toUpperCase()),
  names: SITES.map((site) => site.name),
  sortOrder: SITES.map((_site, i) => i),
  attributes: [
    {
      id: 'a-region',
      code: 'REGION',
      name: 'Region',
      valueIndex: int32Base64(SITES.map((site) => site.region)),
      values: {
        ids: ['north', 'south'],
        codes: ['NORTH', 'SOUTH'],
        descriptions: ['North', 'South'],
        sortOrder: [0, 1],
      },
    },
  ],
};

LARGE_MEMBERS['channel'] = {
  dimensionId: 'channel',
  mainItem: { attributeId: 'a-channel', name: 'Channel' },
  ids: CHANNELS.map((channel) => channel.id),
  codes: CHANNELS.map((channel) => channel.id.toUpperCase()),
  names: CHANNELS.map((channel) => channel.name),
  sortOrder: CHANNELS.map((_channel, i) => i),
  attributes: [],
};

const regionalPositions: number[] = [];
for (let item = 0; item < REGIONAL_ITEMS; item += 1) {
  for (let site = 0; site < SITES.length; site += 1) {
    for (let channel = 0; channel < CHANNELS.length; channel += 1) {
      regionalPositions.push(item, site, channel);
    }
  }
}

export const REGIONAL_INTERSECTIONS = {
  modelVersion: 1,
  cubeId: 'regional',
  dimensionIds: ['product', 'location', 'channel'],
  intersections: {
    stride: 3,
    count: regionalPositions.length / 3,
    data: int32Base64(regionalPositions),
  },
};

/**
 * A worksheet at the budgets' shape (tech spec §12): ten row attributes from two dimensions, eight
 * of Product (Category, six more, then the item) and two of Location (Region, Site), over 2,000
 * items at 4 sites, so fully expanded it has tens of thousands of rows.
 */
export const TEN_ATTRIBUTE_WORKSHEET = {
  id: '33',
  name: 'Ten attribute plan',
  rows: [
    { dimensionId: 'product', attributeId: 'a-category' },
    ...EXTRA_ATTRIBUTES.map((attribute) => ({
      dimensionId: 'product',
      attributeId: attribute.id,
    })),
    { dimensionId: 'product', attributeId: 'a-item' },
    { dimensionId: 'location', attributeId: 'a-region' },
    { dimensionId: 'location', attributeId: 'a-site' },
  ],
  measureIds: ['w-units', 'w-forecast'],
  horizon: { startPeriodId: 'q-2024-1', endPeriodId: 'q-2027-4' },
  defaultView: { rowDepth: 2, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

const widePositions: number[] = [];
for (let item = 0; item < leaves; item += 1) {
  for (let site = 0; site < SITES.length; site += 1) {
    widePositions.push(item, site);
  }
}

export const WIDE_INTERSECTIONS = {
  modelVersion: 1,
  cubeId: 'wide',
  dimensionIds: ['product', 'location'],
  intersections: {
    stride: 2,
    count: widePositions.length / 2,
    data: int32Base64(widePositions),
  },
};
