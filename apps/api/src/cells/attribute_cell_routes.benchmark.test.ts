import { performance } from 'node:perf_hooks';
import { recordResult } from '@demandpro/bench';
import type { AttributeCellQueryResult, CellEditResult, PathStep } from '@demandpro/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prng, scaleDocument, type ScaleDocument } from '../attribute_cube/test_support';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
} from '../model_document/attribute_document';
import { attributeStructureOf } from '../attribute_cube/attribute_state';
import { attributeHarness, step, type AttributeHarness } from './attribute_test_support';

/**
 * Tech spec §12 through the HTTP API on the attribute model at the scale target: 50,000
 * intersections (5,000 products × 10 locations), two years of weeks and a worksheet of 10 row
 * attributes from 2 dimensions, so every row is a path of 10 steps. A viewport of 40 rows × 2
 * measures × 26 weeks answers within 50 ms p95 once its scopes are cached and 150 ms cold, a
 * leaf edit round trip within 300 ms p95, a spread of up to 10k leaf cells within 300 ms p95 and
 * a spread of more than 500k leaf cells within 2 s p95. Run with `pnpm test:bench`; the stores are in memory, so the figures leave out the
 * network round trips of DynamoDB and S3 (design §15.1).
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const QUERY_CACHED_P95_MS = 50;
const QUERY_COLD_P95_MS = 150;
const LEAF_EDIT_P95_MS = 300;
const SPREAD_10K_P95_MS = 300;
const SPREAD_500K_P95_MS = 2000;
const WORKSHEET = '901';

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(!enabled)('the cell routes on row paths at the scale target', () => {
  let harness: AttributeHarness;
  let scale: ScaleDocument;
  let document: AttributeModelDocument;
  let product: StandardAttributeDimension;
  let location: StandardAttributeDimension;
  let unitsId: string;
  let forecastId: string;
  let weekIds: readonly string[];
  let quarter: string;

  beforeAll(async () => {
    scale = scaleDocument(WORKSHEET);
    ({ document, product, location } = scale);
    unitsId = document.measures.find((measure) => measure.code === 'UNITS')?.id as string;
    forecastId = document.measures.find((measure) => measure.code === 'FORECAST')?.id as string;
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

  /** The product's steps on the worksheet's row attributes that belong to Product. */
  const productSteps = (at: number): PathStep[] =>
    scale.rows
      .filter((row) => row.dimensionId === product.id)
      .map((row) => {
        if (row.attributeId === product.mainItem.attributeId) {
          return step(row.attributeId, product.mainItems.ids[at] as string);
        }
        const attribute = product.attributes.find((candidate) => candidate.id === row.attributeId);
        const index = (product.mainItems.valueIndex[row.attributeId] as Int32Array)[at] as number;
        return step(row.attributeId, attribute?.values.ids[index] as string);
      });

  /** The same for Location: its region and its site. */
  const locationSteps = (at: number): PathStep[] =>
    scale.rows
      .filter((row) => row.dimensionId === location.id)
      .map((row) => {
        if (row.attributeId === location.mainItem.attributeId) {
          return step(row.attributeId, location.mainItems.ids[at] as string);
        }
        const attribute = location.attributes.find((candidate) => candidate.id === row.attributeId);
        const index = (location.mainItems.valueIndex[row.attributeId] as Int32Array)[at] as number;
        return step(row.attributeId, attribute?.values.ids[index] as string);
      });

  /** A fully expanded row: its product's eight steps, then its site's two (10 steps). */
  const leafPath = (productAt: number, locationAt: number): PathStep[] => [
    ...productSteps(productAt),
    ...locationSteps(locationAt),
  ];

  it('answers a 40-row viewport within the cached and cold budgets (p95)', async () => {
    const weeks = weekIds.slice(0, 26);
    const rows = Array.from({ length: 40 }, (_, at) => leafPath(at, at % 10));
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
          Array.from({ length: 40 }, (_, at) => leafPath(first + at, at % 10)),
          weeks,
        ),
      );
    }
    console.info(
      `row-path viewport p95 cached ${cached.toFixed(1)} ms, cold ${p95(cold).toFixed(1)} ms`,
    );
    recordResult(
      'cells_query_cached_p95',
      cached,
      '40 rows of 10 steps x 2 measures x 26 weeks over HTTP',
    );
    recordResult('cells_query_cold_p95', p95(cold), '40 new rows of 10 steps per query over HTTP');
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
    const leaf = leafPath(0, 0);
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

  it('spreads an edit over up to 10k leaf cells within the budget (p95)', async () => {
    // One category in one region: 100 products × 5 sites × 13 weeks of the quarter.
    const category = product.attributes.find((attribute) => attribute.code === 'CATEGORY');
    const region = location.attributes[0];
    if (category === undefined || region === undefined) {
      throw new Error('the scale model has no category or region');
    }
    const samples: number[] = [];
    let cells = 0;
    for (let run = 0; run < 20; run += 1) {
      const path = [
        step(category.id, category.values.ids[run] as string),
        step(region.id, region.values.ids[run % 2] as string),
      ];
      const expected = await current(path, quarter);
      const { ms, result } = await edit({
        edits: [
          {
            path,
            measureId: forecastId,
            periodId: quarter,
            value: (expected ?? 0) + 1000,
            expectedValue: expected,
            reasonCode: 'TEST',
          },
        ],
      });
      expect(result.rejected).toEqual([]);
      cells = result.applied[0]?.leafCount ?? 0;
      expect(cells).toBeGreaterThan(1000);
      expect(cells).toBeLessThanOrEqual(10_000);
      samples.push(ms);
    }
    console.info(
      `row-path spread of ${String(cells)} leaf cells p95 ${p95(samples).toFixed(1)} ms`,
    );
    recordResult(
      'spread_10k_p95',
      p95(samples),
      `${String(samples.length)} edits of about ${String(cells)} leaf cells over HTTP`,
    );
    expect(p95(samples)).toBeLessThanOrEqual(SPREAD_10K_P95_MS);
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
