import {
  encodeIntersections,
  type AttributeMembersPayload,
  type AttributeModelResponse,
  type AttributeWorksheet,
} from '@demandpro/domain';

/**
 * A small hardware model in the attribute format (tech spec §4.2) for the admin page tests:
 * Server (main item Server Type; attributes Family and Vendor) and Site (main item Site;
 * attribute Region), a Demand cube over both and a Pricing cube over Server only.
 */

const FORMAT = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
} as const;

const measure = (id: string, name: string, cubeId: string) => ({
  id,
  code: name.toUpperCase(),
  name,
  cubeId,
  displayOrder: Number(id),
  aggregation: { default: 'sum' as const },
  editable: true,
  spreadFallback: 'equal' as const,
  numberFormat: FORMAT,
});

export const ATTRIBUTE_MODEL: AttributeModelResponse = {
  format: 2,
  modelVersion: 12,
  dimensions: [
    { id: '9', code: 'TIME', name: 'Time', kind: 'time' },
    {
      id: '1',
      code: 'SERVER',
      name: 'Server',
      kind: 'standard',
      mainItem: { attributeId: '10', name: 'Server Type' },
      attributes: [
        { id: '12', dimensionId: '1', code: 'VENDOR', name: 'Vendor' },
        { id: '11', dimensionId: '1', code: 'FAMILY', name: 'Family' },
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
  ],
  cubes: [
    { id: '5', code: 'DEMAND', name: 'Demand', dimensionIds: ['1', '2'] },
    { id: '6', code: 'PRICING', name: 'Pricing', dimensionIds: ['1'] },
  ],
  measures: [measure('70', 'Units', '5'), measure('71', 'Price', '6')],
  timeConfiguration: {
    type: 'gregorian_iso',
    weekStartDay: 1,
    horizonStartYear: 2026,
    horizonEndYear: 2027,
  },
  scenarios: [{ id: '1', code: 'BASELINE', name: 'Baseline', isDefault: true, status: 'active' }],
};

const column = (positions: readonly number[]): string =>
  encodeIntersections(Int32Array.from(positions), 1).data;

/** Three server types; values in list order: Family `-`, Turin, Genoa; Vendor `-`, Altos, Beta. */
export const SERVER_ITEMS: AttributeMembersPayload = {
  dimensionId: '1',
  mainItem: { attributeId: '10', name: 'Server Type' },
  ids: ['101', '102', '103'],
  codes: ['TURIN-1S-64C', 'GENOA-2S-96C', 'TURIN-2S-128C'],
  names: ['Turin 1S 64-core', 'Genoa 2S 96-core', 'Turin 2S 128-core'],
  sortOrder: [1, 2, 3],
  attributes: [
    {
      id: '11',
      code: 'FAMILY',
      name: 'Family',
      valueIndex: column([1, 2, 1]),
      values: {
        ids: ['110', '111', '112'],
        codes: ['-', 'TURIN', 'GENOA'],
        descriptions: ['-', 'Turin', 'Genoa'],
        sortOrder: [0, 1, 2],
      },
    },
    {
      id: '12',
      code: 'VENDOR',
      name: 'Vendor',
      valueIndex: column([1, 1, 0]),
      values: {
        ids: ['120', '121', '122'],
        codes: ['-', 'ALTOS-COMPUTING', 'BETA-SYSTEMS'],
        descriptions: ['-', 'Altos Computing', 'Beta Systems'],
        sortOrder: [0, 1, 2],
      },
    },
  ],
};

export const SITE_ITEMS: AttributeMembersPayload = {
  dimensionId: '2',
  mainItem: { attributeId: '20', name: 'Site' },
  ids: ['201'],
  codes: ['FRA-1'],
  names: ['Frankfurt 1'],
  sortOrder: [1],
  attributes: [
    {
      id: '21',
      code: 'REGION',
      name: 'Region',
      valueIndex: column([1]),
      values: {
        ids: ['210', '211'],
        codes: ['-', 'EMEA'],
        descriptions: ['-', 'Europe'],
        sortOrder: [0, 1],
      },
    },
  ],
};

/** The time members: All > 2026 > Jan and Feb 2026, as the tree compact payload (D3). */
export const TIME_MEMBERS = {
  modelVersion: 12,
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

export const ATTRIBUTE_WORKSHEET: AttributeWorksheet = {
  id: '7',
  name: 'Hardware demand',
  rows: [
    { dimensionId: '1', attributeId: '11' },
    { dimensionId: '1', attributeId: '12' },
    { dimensionId: '1', attributeId: '10' },
  ],
  measureIds: ['70'],
  horizon: { startPeriodId: '902', endPeriodId: '903' },
  defaultView: { rowDepth: 2, timeDepth: 3 },
  hideNonDimensionedMeasures: false,
};
