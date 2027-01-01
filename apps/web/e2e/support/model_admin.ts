import type { Page } from '@playwright/test';

/**
 * Representative data for the measure, worksheet and scenario admin pages (#119) on an
 * attribute-format model (tech spec D27): a cube per measure family, measures with overrides,
 * weights and custom formats, and names and codes long enough that they must truncate. The fake
 * backend serves the worksheet model; these pages get this one on top of it.
 */

export const LONG_MEASURE_NAME =
  'Forecast demand adjusted for promotions, seasonality and the supplier lead time across the European network';
export const FORECAST_CODE = 'FCST_ADJ';
export const LONG_DIMENSION_NAME =
  'Customer segment for the European wholesale and retail distribution network, including key accounts and franchise partners';
export const LONG_WORKSHEET_NAME =
  'Weekly supply and demand review for the European wholesale and retail distribution network';
export const LONG_SCENARIO_NAME =
  'Downside case with a delayed product launch, a supplier outage and a recession in two regions';
export const LONG_SCENARIO_CODE = 'DOWNSIDE_DELAYED_LAUNCH_SUPPLIER_OUTAGE_AND_RECESSION';

const FORMAT = { decimals: 0, thousandsSeparator: true, negativeStyle: 'minus', nullDisplay: '—' };

/** A standard dimension: its main item has the id `${id}0`, its attribute `${id}1`. */
const standard = (id: string, code: string, name: string, mainItem: string, attribute: string) => ({
  id,
  code,
  name,
  kind: 'standard',
  mainItem: { attributeId: `${id}0`, name: mainItem },
  attributes: [{ id: `${id}1`, dimensionId: id, code: attribute.toUpperCase(), name: attribute }],
});

export const MODEL = {
  format: 2,
  modelVersion: 4,
  dimensions: [
    standard('1', 'PRODUCT', 'Product', 'Item', 'Category'),
    standard('2', 'LOCATION', 'Location', 'Store', 'Region'),
    standard('3', 'SEGMENT', LONG_DIMENSION_NAME, 'Segment', 'Group'),
    { id: '9', code: 'TIME', name: 'Time', kind: 'time' },
  ],
  cubes: [
    { id: '5', code: 'SALES', name: 'Sales', dimensionIds: ['1', '2', '3'] },
    { id: '6', code: 'PRICES', name: 'Prices', dimensionIds: ['1'] },
  ],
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
    {
      id: '71',
      code: 'PRICE',
      name: 'Price',
      cubeId: '6',
      displayOrder: 2,
      aggregation: { default: 'weightedAverage', weightMeasureId: '70' },
      editable: false,
      spreadFallback: 'equal',
      numberFormat: { ...FORMAT, decimals: 2, prefix: '$' },
    },
    {
      id: '72',
      code: 'STOCK',
      name: 'Closing stock',
      cubeId: '5',
      displayOrder: 3,
      aggregation: {
        default: 'sum',
        overrides: [
          { dimensionId: '9', rule: 'last' },
          { dimensionId: '3', rule: 'max' },
        ],
      },
      editable: true,
      spreadFallback: 'reject',
      validation: { min: 0, integer: true },
      numberFormat: { ...FORMAT, suffix: ' pcs', negativeStyle: 'parentheses' },
    },
    {
      id: '73',
      code: FORECAST_CODE,
      name: LONG_MEASURE_NAME,
      cubeId: '5',
      displayOrder: 4,
      aggregation: { default: 'average' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat: { ...FORMAT, decimals: 1, suffix: '%' },
    },
  ],
  timeConfiguration: {
    type: 'gregorian_iso',
    weekStartDay: 1,
    horizonStartYear: 2026,
    horizonEndYear: 2027,
  },
  scenarios: [
    { id: '1', code: 'baseline', name: 'Baseline', isDefault: true, status: 'active' },
    { id: '2', code: 'upside', name: 'Upside', isDefault: false, status: 'active' },
    {
      id: '3',
      code: LONG_SCENARIO_CODE,
      name: LONG_SCENARIO_NAME,
      isDefault: false,
      status: 'active',
    },
    { id: '4', code: 'old_plan', name: 'Old plan', isDefault: false, status: 'archived' },
  ],
};

export const WORKSHEETS = [
  {
    id: '7',
    name: 'Demand review',
    rows: [
      { dimensionId: '1', attributeId: '10' },
      { dimensionId: '2', attributeId: '20' },
    ],
    measureIds: ['70', '72'],
    horizon: { startPeriodId: '103', endPeriodId: '104' },
    defaultView: { rowDepth: 1, timeDepth: 3 },
    hideNonDimensionedMeasures: false,
  },
  {
    id: '8',
    name: LONG_WORKSHEET_NAME,
    rows: [
      { dimensionId: '1', attributeId: '10' },
      { dimensionId: '3', attributeId: '30' },
      { dimensionId: '2', attributeId: '20' },
    ],
    measureIds: ['70', '71', '73'],
    horizon: { startPeriodId: '101', endPeriodId: '102' },
    defaultView: { rowDepth: 3, timeDepth: 2 },
    hideNonDimensionedMeasures: true,
  },
];

// Time members: All(100) > 2026 (101), 2027 (102) > Jan 2026 (103), Feb 2026 (104).
const TIME_MEMBERS = {
  modelVersion: 4,
  dimensionId: '9',
  members: {
    ids: ['100', '101', '102', '103', '104'],
    codes: ['ALL', 'Y2026', 'Y2027', 'M1', 'M2'],
    names: ['All', '2026', '2027', 'Jan 2026', 'Feb 2026'],
    parentIndex: [-1, 0, 0, 1, 1],
    levelIndex: [0, 1, 1, 3, 3],
    sortOrder: [0, 1, 2, 3, 4],
    isLeaf: [false, false, false, true, true],
    attributes: {
      startDate: ['', '2025-12-29', '2027-01-04', '2025-12-29', '2026-01-26'],
      endDate: ['', '2027-01-03', '2028-01-02', '2026-01-25', '2026-02-22'],
    },
  },
};

/** Serves the model, worksheets and time members above, over the fake backend's own answers. */
export async function useModelAdmin(page: Page): Promise<void> {
  // Routes added later are tried first, so these win over the fake backend's.
  await page.route('**/api/model', (route) => route.fulfill({ json: MODEL }));
  await page.route('**/api/aggregators', (route) => route.fulfill({ json: { aggregators: [] } }));
  await page.route('**/api/worksheets', (route) => route.fulfill({ json: WORKSHEETS }));
  await page.route('**/api/dimensions/9/members', (route) => route.fulfill({ json: TIME_MEMBERS }));
}
