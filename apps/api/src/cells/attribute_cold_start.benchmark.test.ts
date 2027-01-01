import { performance } from 'node:perf_hooks';
import { median, recordResult } from '@demandpro/bench';
import type { AttributeCellQueryResult, CellEditResult, PathStep } from '@demandpro/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { attributeStructureOf } from '../attribute_cube/attribute_state';
import { prng, scaleDocument } from '../attribute_cube/test_support';
import { ScenarioCubesMachine } from '../cube';
import type { AttributeModelDocument } from '../model_document/attribute_document';
import { AttributeCellQueryService } from './attribute_cell_services';
import { attributeHarness, step, type AttributeHarness } from './attribute_test_support';
import { ScenarioRegistry } from './scenario_registry';

/**
 * Tech spec §12, cold starts, on the attribute model at the scale target: 50,000 intersections,
 * 5 measures, two years of weeks and a worksheet of 10 row attributes. A fresh instance (an empty
 * `ScenarioRegistry` over the same stores, as a new Lambda) loads the model document, the
 * scenario's base and the log entries after it within 5 s, and answers the first viewport
 * query within 5 s of the request reaching it. Lambda's init (about 0.6 s, SP §18.2) and the
 * network of S3 and DynamoDB come on top; the stores here are in memory. Run with
 * `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const COLD_START_MS = 5000;
const FIRST_REQUEST_MS = 5000;
const WORKSHEET = '901';
const SAMPLES = 3;
const EDITS_AFTER_BASE = 100;

vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 });

describe.skipIf(!enabled)('a cold instance at the scale target', () => {
  let harness: AttributeHarness;
  let document: AttributeModelDocument;
  let viewport: PathStep[][];
  let measureIds: string[];
  let weeks: readonly string[];
  let baseBytes = 0;

  function instance(): ScenarioRegistry {
    return new ScenarioRegistry(harness.log, harness.blobs, new ScenarioCubesMachine(), {
      maxScenarios: 2,
      replica: { sleep: () => Promise.resolve() },
    });
  }

  beforeAll(async () => {
    const scale = scaleDocument(WORKSHEET);
    document = scale.document;
    // Five measures, as the budget is stated: two more sums beside UNITS, FORECAST and PRICE.
    const units = document.measures.find((measure) => measure.code === 'UNITS');
    if (units === undefined) {
      throw new Error('the demo model has no UNITS measure');
    }
    for (const n of [1, 2]) {
      document.measures.push({
        ...units,
        id: String(900 + n),
        code: `EXTRA_${String(n)}`,
        name: `Extra ${String(n)}`,
        displayOrder: 100 + n,
      });
    }
    const cube = document.cubes[0];
    if (cube === undefined) {
      throw new Error('the demo model has no cube');
    }
    const structure = attributeStructureOf(document, cube.id);
    weeks = structure.weekIds;
    const random = prng(3);
    const size = structure.rowCount * structure.weekCount;
    const columns = new Map<string, Float64Array>();
    for (const measure of document.measures.filter((candidate) => candidate.cubeId === cube.id)) {
      columns.set(
        measure.id,
        Float64Array.from({ length: size }, () =>
          random() < 0.9 ? Math.round(random() * 100) : Number.NaN,
        ),
      );
    }
    measureIds = document.worksheets[0]?.measureIds.slice(0, 2) ?? [];
    harness = await attributeHarness(document, { values: new Map([[cube.id, columns]]) });
    const base = harness.blobs.get(`bases/${harness.scenarioId}/seed.bin`);
    baseBytes = (await base)?.byteLength ?? 0;

    // Edits the base does not hold: the new instance replays them (catch-up).
    const { product, location } = scale;
    const leaf = [
      step(product.mainItem.attributeId, product.mainItems.ids[0] as string),
      step(location.mainItem.attributeId, location.mainItems.ids[0] as string),
    ];
    const forecastId = document.measures.find((measure) => measure.code === 'FORECAST')
      ?.id as string;
    for (let at = 0; at < EDITS_AFTER_BASE; at += 1) {
      const periodId = weeks[at % weeks.length] as string;
      const read = await harness.app.inject({
        method: 'POST',
        url: '/api/cells/query',
        payload: {
          scenarioId: harness.scenarioId,
          worksheetId: WORKSHEET,
          rows: [{ path: leaf }],
          measureIds: [forecastId],
          periodIds: [periodId],
        },
      });
      const expected = (read.json() as AttributeCellQueryResult).values[0]?.[0]?.[0] ?? null;
      const response = await harness.app.inject({
        method: 'PATCH',
        url: '/api/cells',
        payload: {
          scenarioId: harness.scenarioId,
          worksheetId: WORKSHEET,
          edits: [
            {
              path: leaf,
              measureId: forecastId,
              periodId,
              value: 1000 + at,
              expectedValue: expected,
              reasonCode: 'TEST',
            },
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      expect((response.json() as CellEditResult).applied).toHaveLength(1);
    }

    viewport = Array.from({ length: 40 }, (_, at) => [
      step(product.mainItem.attributeId, product.mainItems.ids[at] as string),
      step(location.mainItem.attributeId, location.mainItems.ids[at % 10] as string),
    ]);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('loads the model document, the base and the log after it within the cold start budget', async () => {
    const samples: number[] = [];
    for (let run = 0; run < SAMPLES; run += 1) {
      const registry = instance();
      const started = performance.now();
      const version = await registry.read(harness.scenarioId, (view) => view.version);
      samples.push(performance.now() - started);
      expect(version).toBeGreaterThan(EDITS_AFTER_BASE);
    }
    const result = median(samples);
    console.info(
      `cold start ${result.toFixed(0)} ms (${samples.map((ms) => ms.toFixed(0)).join(', ')}), base ${String(Math.round(baseBytes / 1024 / 1024))} MiB compressed`,
    );
    recordResult(
      'cold_start',
      result,
      `model document, ${String(Math.round(baseBytes / 1024 / 1024))} MiB base of 50000 intersections × 105 weeks × 5 measures and ${String(EDITS_AFTER_BASE)} entries of catch-up, median of ${String(SAMPLES)}, memory stores`,
    );
    expect(result).toBeLessThanOrEqual(COLD_START_MS);
  });

  it('answers the first viewport of a cold instance within the budget', async () => {
    const samples: number[] = [];
    for (let run = 0; run < SAMPLES; run += 1) {
      const queries = new AttributeCellQueryService(instance());
      const started = performance.now();
      const result: AttributeCellQueryResult = await queries.query({
        scenarioId: harness.scenarioId,
        worksheetId: WORKSHEET,
        rows: viewport.map((path) => ({ path })),
        measureIds,
        periodIds: weeks.slice(0, 26),
      });
      samples.push(performance.now() - started);
      expect(result.values).toHaveLength(viewport.length);
    }
    const result = median(samples);
    console.info(
      `first request of a cold instance ${result.toFixed(0)} ms (${samples.map((ms) => ms.toFixed(0)).join(', ')})`,
    );
    recordResult(
      'idle_resume',
      result,
      `cold instance to the first 40 × 2 × 26 viewport, median of ${String(SAMPLES)}, memory stores; Lambda init (about 0.6 s) and S3 and DynamoDB round trips come on top`,
    );
    expect(result).toBeLessThanOrEqual(FIRST_REQUEST_MS);
  });
});
