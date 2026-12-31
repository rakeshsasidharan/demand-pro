import { encodeIntersections } from '@demandpro/domain';
import type { Page } from '@playwright/test';

/**
 * Representative data for the admin pages on an attribute-format model (#233, tech spec D27):
 * a Server dimension whose main item is the server type, with Family, Vendor and Sockets
 * attributes and enough main items that the Members table scrolls; a Site dimension with a
 * Region attribute; time; a Demand cube over both and a worksheet grouped Family › Vendor ›
 * Server Type. The fake backend serves the tree model; these pages get this one on top of it.
 */

export const LONG_SERVER_NAME =
  'Turin 2-socket 128-core high-memory server for in-memory analytics and large virtual machine hosts';

const FORMAT = { decimals: 0, thousandsSeparator: true, negativeStyle: 'minus', nullDisplay: '—' };

export const ATTRIBUTE_MODEL = {
  format: 2,
  modelVersion: 3,
  dimensions: [
    {
      id: '1',
      code: 'SERVER',
      name: 'Server',
      kind: 'standard',
      mainItem: { attributeId: '10', name: 'Server Type' },
      attributes: [
        { id: '11', dimensionId: '1', code: 'FAMILY', name: 'Family' },
        { id: '12', dimensionId: '1', code: 'VENDOR', name: 'Vendor' },
        { id: '13', dimensionId: '1', code: 'SOCKETS', name: 'Sockets' },
      ],
    },
    {
      id: '2',
      code: 'SITE',
      name: 'Site',
      kind: 'standard',
      mainItem: { attributeId: '20', name: 'Site' },
      attributes: [{ id: '21', dimensionId: '2', code: 'REGION', name: 'Region' }],
    },
    { id: '9', code: 'TIME', name: 'Time', kind: 'time' },
  ],
  cubes: [{ id: '5', code: 'DEMAND', name: 'Demand', dimensionIds: ['1', '2'] }],
  measures: [
    {
      id: '70',
      code: 'UNITS',
      name: 'Units',
      cubeId: '5',
      displayOrder: 1,
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat: FORMAT,
    },
  ],
  timeConfiguration: {
    type: 'gregorian_iso',
    weekStartDay: 1,
    horizonStartYear: 2026,
    horizonEndYear: 2027,
  },
  scenarios: [{ id: '1', code: 'BASELINE', name: 'Baseline', isDefault: true, status: 'active' }],
};

interface ValueList {
  readonly codes: readonly string[];
  readonly descriptions: readonly string[];
}

const FAMILY: ValueList = {
  codes: ['-', 'TURIN', 'GENOA', 'BERGAMO'],
  descriptions: ['-', 'Turin', 'Genoa', 'Bergamo'],
};
const VENDOR: ValueList = {
  codes: ['-', 'ALTOS', 'BETA', 'CORVID'],
  descriptions: ['-', 'Altos Computing', 'Beta Systems', 'Corvid Hardware'],
};
const SOCKETS: ValueList = {
  codes: ['-', '1S', '2S'],
  descriptions: ['-', '1 socket', '2 sockets'],
};

/** 40 server types, so the Members table scrolls; the first has a long name. */
const ITEM_COUNT = 40;
const items = Array.from({ length: ITEM_COUNT }, (_, index) => {
  const family = (index % 3) + 1;
  const sockets = (index % 2) + 1;
  const cores = 32 * ((index % 4) + 1);
  const familyName = FAMILY.descriptions[family] ?? '';
  return {
    code: `${FAMILY.codes[family]}-${SOCKETS.codes[sockets]}-${cores}C-${String(index + 1).padStart(2, '0')}`,
    name:
      index === 0
        ? LONG_SERVER_NAME
        : `${familyName} ${sockets}-socket ${cores}-core, rev ${index + 1}`,
    family,
    // Every fifth server has no vendor yet: the blank value `-`.
    vendor: index % 5 === 4 ? 0 : (index % 3) + 1,
    sockets,
  };
});

const column = (positions: readonly number[]): string =>
  encodeIntersections(Int32Array.from(positions), 1).data;

const values = (prefix: string, list: ValueList) => ({
  ids: list.codes.map((_code, index) => `${prefix}${index}`),
  codes: [...list.codes],
  descriptions: [...list.descriptions],
  sortOrder: list.codes.map((_code, index) => index),
});

export const SERVER_ITEMS = {
  dimensionId: '1',
  mainItem: { attributeId: '10', name: 'Server Type' },
  ids: items.map((_item, index) => String(1000 + index)),
  codes: items.map((item) => item.code),
  names: items.map((item) => item.name),
  sortOrder: items.map((_item, index) => index + 1),
  attributes: [
    {
      id: '11',
      code: 'FAMILY',
      name: 'Family',
      valueIndex: column(items.map((item) => item.family)),
      values: values('110', FAMILY),
    },
    {
      id: '12',
      code: 'VENDOR',
      name: 'Vendor',
      valueIndex: column(items.map((item) => item.vendor)),
      values: values('120', VENDOR),
    },
    {
      id: '13',
      code: 'SOCKETS',
      name: 'Sockets',
      valueIndex: column(items.map((item) => item.sockets)),
      values: values('130', SOCKETS),
    },
  ],
};

export const SITE_ITEMS = {
  dimensionId: '2',
  mainItem: { attributeId: '20', name: 'Site' },
  ids: ['2001', '2002'],
  codes: ['FRA-1', 'DAL-2'],
  names: ['Frankfurt 1', 'Dallas 2'],
  sortOrder: [1, 2],
  attributes: [
    {
      id: '21',
      code: 'REGION',
      name: 'Region',
      valueIndex: column([1, 2]),
      values: values('210', {
        codes: ['-', 'EMEA', 'AMER'],
        descriptions: ['-', 'Europe', 'Americas'],
      }),
    },
  ],
};

/** All › 2026 › Jan and Feb 2026, the tree compact payload the time dimension keeps (D3). */
export const TIME_MEMBERS = {
  modelVersion: 3,
  dimensionId: '9',
  members: {
    ids: ['900', '901', '902', '903'],
    codes: ['ALL', 'Y2026', 'M1', 'M2'],
    names: ['All', '2026', 'Jan 2026', 'Feb 2026'],
    parentIndex: [-1, 0, 1, 1],
    levelIndex: [0, 1, 3, 3],
    sortOrder: [0, 1, 2, 3],
    isLeaf: [false, false, true, true],
    attributes: {
      startDate: ['', '2025-12-29', '2025-12-29', '2026-01-26'],
      endDate: ['', '2026-12-27', '2026-01-25', '2026-02-22'],
    },
  },
};

export const ATTRIBUTE_WORKSHEETS = [
  {
    id: '7',
    name: 'Server demand by family',
    rows: [
      { dimensionId: '1', attributeId: '11' },
      { dimensionId: '1', attributeId: '12' },
      { dimensionId: '2', attributeId: '21' },
      { dimensionId: '1', attributeId: '10' },
    ],
    measureIds: ['70'],
    horizon: { startPeriodId: '902', endPeriodId: '903' },
    defaultView: { rowDepth: 2, timeDepth: 3 },
    hideNonDimensionedMeasures: false,
  },
];

const MEMBERS: Record<string, unknown> = { '1': SERVER_ITEMS, '2': SITE_ITEMS, '9': TIME_MEMBERS };

/** Serves the attribute model, its main items and worksheets, over the fake backend's answers. */
export async function useAttributeModel(page: Page): Promise<void> {
  // Routes added later are tried first, so these win over the fake backend's.
  await page.route('**/api/model', (route) => route.fulfill({ json: ATTRIBUTE_MODEL }));
  await page.route('**/api/aggregators', (route) => route.fulfill({ json: { aggregators: [] } }));
  await page.route('**/api/worksheets', (route) => route.fulfill({ json: ATTRIBUTE_WORKSHEETS }));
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
      : route.fulfill({ json: members });
  });
}
