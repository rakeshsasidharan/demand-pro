import type { Page } from '@playwright/test';
import { SECOND_WORKSHEET } from './fake_backend';
import { DIMENSION_MODEL, useDimensionModel } from './dimension_admin';
import { WORKSHEET } from '../../src/test_fixtures';

/**
 * Representative data for the time, cube and general pages (#118): a configured calendar with
 * 53-week years, cubes with long names and many dimensions, intersections, and a worksheet list
 * with a name long enough that it must truncate.
 */

export const LONG_CUBE_NAME =
  'Regional wholesale and retail demand by product, location and customer segment';
export const LONG_WORKSHEET_NAME =
  'Quarterly demand and supply review for the European wholesale and retail distribution network';

export const GENERAL_MODEL = {
  ...DIMENSION_MODEL,
  cubes: [
    { id: 'demand', code: 'DEMAND', name: 'Demand', dimensionIds: ['product', 'location'] },
    {
      id: 'segments',
      code: 'REGIONAL_WHOLESALE_AND_RETAIL_DEMAND_BY_SEGMENT',
      name: LONG_CUBE_NAME,
      dimensionIds: ['product', 'location', 'segment'],
    },
    { id: 'supply', code: 'SUPPLY', name: 'Supply', dimensionIds: ['product'] },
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
    horizonStartYear: 2025,
    horizonEndYear: 2030,
    closedThrough: '2025-06-29',
  },
  scenarios: [{ id: 's-plan', code: 'PLAN', name: 'Plan', isDefault: true, status: 'active' }],
};

/** `positions` (row-major, one entry per cube dimension) as the compact payload of tech spec §8.2. */
function intersections(stride: number, positions: readonly number[]) {
  const bytes = Buffer.alloc(positions.length * 4);
  positions.forEach((position, index) => bytes.writeInt32LE(position, index * 4));
  return { stride, count: positions.length / stride, data: bytes.toString('base64') };
}

const INTERSECTIONS: Record<string, { dimensionIds: string[]; positions: number[] }> = {
  demand: {
    dimensionIds: ['product', 'location'],
    positions: [0, 0, 1, 0, 2, 0, 3, 0, 4, 0],
  },
  segments: { dimensionIds: ['product', 'location', 'segment'], positions: [0, 0, 0, 3, 0, 0] },
  supply: { dimensionIds: ['product'], positions: [] },
};

/** Serves the model, the members and each cube's intersections over the fake backend's. */
export async function useGeneralModel(page: Page): Promise<void> {
  await useDimensionModel(page);
  // Routes added later are tried first.
  await page.route('**/api/model', (route) => route.fulfill({ json: GENERAL_MODEL }));
  await page.route(/\/api\/cubes\/[^/]+\/intersections$/, (route) => {
    const id = /\/api\/cubes\/([^/]+)\/intersections$/.exec(
      new URL(route.request().url()).pathname,
    )?.[1];
    const cube = id === undefined ? undefined : INTERSECTIONS[id];
    return cube === undefined
      ? route.fulfill({
          status: 404,
          json: { error: { code: 'not_found', message: 'No such cube' } },
        })
      : route.fulfill({
          json: {
            modelVersion: 1,
            cubeId: id,
            dimensionIds: cube.dimensionIds,
            intersections: intersections(cube.dimensionIds.length, cube.positions),
          },
        });
  });
}

/** A worksheet list with several worksheets, one of them with a very long name. */
export async function useWorksheetList(page: Page): Promise<void> {
  await page.route('**/api/model', (route) => route.fulfill({ json: GENERAL_MODEL }));
  await page.route('**/api/worksheets', (route) =>
    route.fulfill({
      json: [
        { ...WORKSHEET, measureIds: ['units'] },
        { ...SECOND_WORKSHEET, measureIds: ['units'] },
        { ...WORKSHEET, id: '9', name: LONG_WORKSHEET_NAME, measureIds: ['units'] },
        { ...WORKSHEET, id: '10', name: 'Promotion uplift', measureIds: ['units'] },
        { ...WORKSHEET, id: '11', name: 'Safety stock', measureIds: ['units'] },
      ],
    }),
  );
}
