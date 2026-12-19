import type { Page } from '@playwright/test';

/**
 * Representative data for the dimension admin pages (#117): a few dimensions, one with a name
 * and code long enough that they must truncate, and a product tree with a long member name.
 * The fake backend serves the worksheet model; these pages get this one on top of it.
 */

export const LONG_DIMENSION_NAME =
  'Customer segment for the European wholesale and retail distribution network';
export const LONG_MEMBER_NAME =
  'Premium cold-pressed organic orange and mango juice, family size multipack of twelve';

export const DIMENSION_MODEL = {
  modelVersion: 1,
  dimensions: [
    {
      id: 'product',
      code: 'PRODUCT',
      name: 'Product',
      kind: 'standard',
      levels: [
        { id: 'l-category', name: 'Category', depth: 0 },
        { id: 'l-subcategory', name: 'Subcategory', depth: 1 },
        { id: 'l-item', name: 'Item', depth: 2 },
      ],
    },
    {
      id: 'location',
      code: 'LOCATION',
      name: 'Location',
      kind: 'standard',
      levels: [
        { id: 'l-region', name: 'Region', depth: 0 },
        { id: 'l-country', name: 'Country', depth: 1 },
        { id: 'l-store', name: 'Store', depth: 2 },
      ],
    },
    {
      id: 'segment',
      code: 'CUSTOMER_SEGMENT_EUROPE_WHOLESALE_AND_RETAIL',
      name: LONG_DIMENSION_NAME,
      kind: 'standard',
      levels: [
        {
          id: 'l-group',
          name: 'Segment group by trading region, sales channel, the size of the customer account and the contract renewal cycle agreed with the account manager',
          depth: 0,
        },
        { id: 'l-segment', name: 'Segment', depth: 1 },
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
  cubes: [],
  measures: [],
  timeConfiguration: null,
  scenarios: [],
};

interface Member {
  readonly code: string;
  readonly name: string;
  readonly parent?: string;
  readonly level: number;
  readonly attributes?: Record<string, string | number | boolean>;
}

/** All › Beverages › Juice › … and siblings: three levels below the root. */
const PRODUCT_MEMBERS: readonly Member[] = [
  { code: 'ALL', name: 'All', level: 0 },
  { code: 'BEV', name: 'Beverages', parent: 'ALL', level: 1 },
  { code: 'BEV_JUICE', name: 'Juice', parent: 'BEV', level: 2 },
  {
    code: 'JUICE_OJ_MANGO_12',
    name: LONG_MEMBER_NAME,
    parent: 'BEV_JUICE',
    level: 3,
    attributes: { colour: 'orange', size_ml: 12000, organic: true },
  },
  { code: 'JUICE_APPLE_1L', name: 'Apple juice 1 l', parent: 'BEV_JUICE', level: 3 },
  { code: 'BEV_WATER', name: 'Sparkling water', parent: 'BEV', level: 2 },
  { code: 'WATER_LEMON_6', name: 'Lemon sparkling water 6-pack', parent: 'BEV_WATER', level: 3 },
  { code: 'SNACK', name: 'Snacks', parent: 'ALL', level: 1 },
  { code: 'SNACK_CHIPS', name: 'Chips', parent: 'SNACK', level: 2 },
  { code: 'CHIPS_SALT_200', name: 'Sea salt chips 200 g', parent: 'SNACK_CHIPS', level: 3 },
  { code: 'DAIRY', name: 'Dairy', parent: 'ALL', level: 1 },
  { code: 'DAIRY_YOG', name: 'Yoghurt', parent: 'DAIRY', level: 2 },
];

function compact(members: readonly Member[]) {
  const index = new Map(members.map((member, i) => [member.code, i]));
  const attributeNames = [...new Set(members.flatMap((m) => Object.keys(m.attributes ?? {})))];
  return {
    ids: members.map((_member, i) => String(i + 1)),
    codes: members.map((member) => member.code),
    names: members.map((member) => member.name),
    parentIndex: members.map((member) =>
      member.parent === undefined ? -1 : (index.get(member.parent) ?? -1),
    ),
    levelIndex: members.map((member) => member.level),
    sortOrder: members.map((_member, i) => i),
    isLeaf: members.map((member) => !members.some((candidate) => candidate.parent === member.code)),
    attributes: Object.fromEntries(
      attributeNames.map((name) => [
        name,
        members.map((member) => member.attributes?.[name] ?? null),
      ]),
    ),
  };
}

const MEMBERS: Record<string, readonly Member[]> = {
  product: PRODUCT_MEMBERS,
  location: [{ code: 'ALL', name: 'All', level: 0 }],
  segment: [
    { code: 'ALL', name: 'All', level: 0 },
    { code: 'WHOLESALE', name: 'Wholesale', parent: 'ALL', level: 1 },
  ],
};

/** Serves the model and members above to the page, over the fake backend's own answers. */
export async function useDimensionModel(page: Page): Promise<void> {
  // Routes added later are tried first, so these win over the fake backend's.
  await page.route('**/api/model', (route) => route.fulfill({ json: DIMENSION_MODEL }));
  await page.route(/\/api\/dimensions\/[^/]+\/members$/, (route) => {
    const id = /\/api\/dimensions\/([^/]+)\/members$/.exec(
      new URL(route.request().url()).pathname,
    )?.[1];
    const members = id === undefined ? undefined : MEMBERS[id];
    return members === undefined
      ? route.fulfill({
          status: 404,
          json: { error: { code: 'not_found', message: 'No such dimension' } },
        })
      : route.fulfill({ json: { modelVersion: 1, dimensionId: id, members: compact(members) } });
  });
}
