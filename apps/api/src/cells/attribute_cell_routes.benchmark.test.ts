import { performance } from 'node:perf_hooks';
import { recordResult } from '@demandpro/bench';
import type { AttributeCellQueryResult, CellEditResult, PathStep } from '@demandpro/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prng } from '../attribute_cube/test_support';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
} from '../model_document/attribute_document';
import { convertToAttributes } from '../model_document/convert_attributes';
import { buildDemoDocument } from '../model_document/test_support';
import { attributeStructureOf } from '../attribute_cube/attribute_state';
import { attributeHarness, step, type AttributeHarness } from './attribute_test_support';

/**
 * Tech spec §12 through the HTTP API on the attribute model at the scale target: 50,000
 * intersections (5,000 products × 10 locations) and two years of weeks. A viewport of 40 rows
 * × 2 measures × 26 weeks answers within 50 ms p95 once its scopes are cached and 150 ms cold,
 * a leaf edit round trip within 300 ms p95, and a spread of more than 500k leaf cells within
 * 2 s p95. Run with `pnpm test:bench`; the stores are in memory, so the figures leave out the
 * network round trips of DynamoDB and S3 (design §15.1).
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const QUERY_CACHED_P95_MS = 50;
const QUERY_COLD_P95_MS = 150;
const LEAF_EDIT_P95_MS = 300;
const SPREAD_500K_P95_MS = 2000;
const WORKSHEET = '901';

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(!enabled)('the cell routes on row paths at the scale target', () => {
  let harness: AttributeHarness;
  let document: AttributeModelDocument;
  let product: StandardAttributeDimension;
  let location: StandardAttributeDimension;
  let unitsId: string;
  let forecastId: string;
  let weekIds: readonly string[];
  let quarter: string;

  beforeAll(async () => {
    document = convertToAttributes(
      buildDemoDocument({ products: 5000, locations: 10, years: 2 }),
    ).document;
    const standard = document.dimensions.filter(
      (dimension): dimension is StandardAttributeDimension => dimension.kind === 'standard',
    );
    product = standard.find(
      (dimension) => dimension.code === 'PRODUCT',
    ) as StandardAttributeDimension;
    location = standard.find(
      (dimension) => dimension.code === 'LOCATION',
    ) as StandardAttributeDimension;
    unitsId = document.measures.find((measure) => measure.code === 'UNITS')?.id as string;
    forecastId = document.measures.find((measure) => measure.code === 'FORECAST')?.id as string;
    const family = product.attributes.find((attribute) => attribute.code === 'FAMILY');
    document.worksheets = [
      {
        id: WORKSHEET,
        name: 'Scale',
        rows: [
          { dimensionId: product.id, attributeId: family?.id as string },
          { dimensionId: product.id, attributeId: product.mainItem.attributeId },
          { dimensionId: location.id, attributeId: location.mainItem.attributeId },
        ],
        measureIds: [unitsId, forecastId],
        horizon: { startPeriodId: '1', endPeriodId: '1' },
        defaultView: { rowDepth: 1, timeDepth: 1 },
        hideNonDimensionedMeasures: false,
      },
    ];
    const cube = document.cubes[0];
    if (cube === undefined) {
      throw new Error('the demo model has no cube');
    }
    const structure = attributeStructureOf(document, cube.id);
    weekIds = structure.weekIds;
    quarter = [...structure.periodWeeks.entries()].find(
      ([, [lo, hi]]) => hi - lo >= 12 && hi - lo <= 14,
    )?.[0] as string;
    const random = prng(11);
    const size = structure.rowCount * structure.weekCount;
    const units = Float64Array.from({ length: size }, () =>
      random() < 0.9 ? Math.round(random() * 100) : Number.NaN,
    );
    const columns = new Map<string, Float64Array>();
    for (const measure of document.measures.filter((candidate) => candidate.cubeId === cube.id)) {
      columns.set(
        measure.id,
        measure.id === unitsId ? units : new Float64Array(size).fill(Number.NaN),
      );
    }
    harness = await attributeHarness(document, { values: new Map([[cube.id, columns]]) });
    expect(structure.rowCount).toBe(50_000);
  });

  afterAll(async () => {
    await harness.close();
  });

  async function viewport(paths: readonly PathStep[][], weeks: readonly string[]): Promise<number> {
    const started = performance.now();
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: harness.scenarioId,
        worksheetId: WORKSHEET,
        rows: paths.map((path) => ({ path })),
        measureIds: [unitsId, forecastId],
        periodIds: weeks,
      },
    });
    const elapsed = performance.now() - started;
    expect(response.statusCode).toBe(200);
    expect((response.json() as AttributeCellQueryResult).values).toHaveLength(paths.length);
    return elapsed;
  }

  async function edit(
    body: Record<string, unknown>,
  ): Promise<{ ms: number; result: CellEditResult }> {
    const started = performance.now();
    const response = await harness.app.inject({
      method: 'PATCH',
      url: '/api/cells',
      payload: { scenarioId: harness.scenarioId, worksheetId: WORKSHEET, ...body },
    });
    const ms = performance.now() - started;
    expect(response.statusCode).toBe(200);
    return { ms, result: response.json() as CellEditResult };
  }

  const productPath = (at: number): PathStep[] => [
    step(product.mainItem.attributeId, product.mainItems.ids[at] as string),
  ];

  it('answers a 40-row viewport within the cached and cold budgets (p95)', async () => {
    const weeks = weekIds.slice(0, 26);
    const rows = Array.from({ length: 40 }, (_, at) => productPath(at));
    await viewport(rows, weeks);
    const samples: number[] = [];
    for (let run = 0; run < 40; run += 1) {
      samples.push(await viewport(rows, weeks));
    }
    const cached = p95(samples);
    const cold: number[] = [];
    for (let run = 0; run < 20; run += 1) {
      const first = 1000 + run * 40;
      cold.push(
        await viewport(
          Array.from({ length: 40 }, (_, at) => productPath(first + at)),
          weeks,
        ),
      );
    }
    console.info(
      `row-path viewport p95 cached ${cached.toFixed(1)} ms, cold ${p95(cold).toFixed(1)} ms`,
    );
    recordResult('cells_query_cached_p95', cached, '40 rows x 2 measures x 26 weeks over HTTP');
    recordResult('cells_query_cold_p95', p95(cold), '40 new rows per query over HTTP');
    expect(cached).toBeLessThanOrEqual(QUERY_CACHED_P95_MS);
    expect(p95(cold)).toBeLessThanOrEqual(QUERY_COLD_P95_MS);
  });

  /** The forecast of a cell as the API answers it now. */
  async function current(path: readonly PathStep[], periodId: string): Promise<number | null> {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: harness.scenarioId,
        worksheetId: WORKSHEET,
        rows: [{ path }],
        measureIds: [forecastId],
        periodIds: [periodId],
      },
    });
    return (response.json() as AttributeCellQueryResult).values[0]?.[0]?.[0] ?? null;
  }

  it('edits a leaf cell within the budget (p95)', async () => {
    const leaf = [
      ...productPath(0),
      step(location.mainItem.attributeId, location.mainItems.ids[0] as string),
    ];
    const week = weekIds[1] as string;
    const samples: number[] = [];
    let expected = await current(leaf, week);
    for (let run = 0; run < 40; run += 1) {
      const value = 500 + run;
      const { ms, result } = await edit({
        edits: [
          {
            path: leaf,
            measureId: forecastId,
            periodId: week,
            value,
            expectedValue: expected,
            reasonCode: 'TEST',
          },
        ],
      });
      expect(result.applied).toHaveLength(1);
      expected = value;
      samples.push(ms);
    }
    console.info(`row-path leaf edit p95 ${p95(samples).toFixed(1)} ms`);
    recordResult('leaf_edit_p95', p95(samples), '40 edits over HTTP on the memory stores');
    expect(p95(samples)).toBeLessThanOrEqual(LEAF_EDIT_P95_MS);
  });

  it('spreads an edit over more than 500k leaf cells within the budget (p95)', async () => {
    const samples: number[] = [];
    let expected = await current([], quarter);
    for (let run = 0; run < 5; run += 1) {
      const value = 50_000_000 + run * 1000;
      const { ms, result } = await edit({
        edits: [
          {
            path: [],
            measureId: forecastId,
            periodId: quarter,
            value,
            expectedValue: expected,
            reasonCode: 'TEST',
          },
        ],
      });
      expect(result.rejected).toEqual([]);
      expect(result.applied[0]?.leafCount).toBeGreaterThan(500_000);
      expected = value;
      samples.push(ms);
    }
    console.info(
      `row-path 500k spread p95 ${p95(samples).toFixed(0)} ms: ${samples.map((ms) => ms.toFixed(0)).join(', ')}`,
    );
    recordResult('spread_500k_p95', p95(samples), `${String(samples.length)} edits over HTTP`);
    expect(p95(samples)).toBeLessThanOrEqual(SPREAD_500K_P95_MS);
  });
});
