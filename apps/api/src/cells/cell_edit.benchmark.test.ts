import { performance } from 'node:perf_hooks';
import { recordResult } from '@demandpro/bench';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { buildFixture, one, ACTOR, type Fixture } from '../model/test_support';
import { CubeRegistry, InMemorySnapshotStore } from '../snapshot';
import type { FastifyInstance } from 'fastify';

/**
 * Tech spec §7.2, §12: a leaf edit round trip takes 300 ms or less (p95) and a spread over
 * 500k leaf cells takes 2 s or less (p95). The model here has about 6,000 intersections and two
 * years of weeks, so "All × All × the whole horizon" touches more than 600k leaf cells.
 * Run with `pnpm test:bench` against a PostgreSQL server (DEMANDPRO_TEST_DATABASE_URL or Docker).
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const LEAF_EDIT_P95_BUDGET_MS = 300;
const SPREAD_500K_P95_BUDGET_MS = 2000;

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const database: TestDatabase | undefined = enabled ? await createTestDatabase() : undefined;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(!enabled || database === undefined)('cell edit benchmark', () => {
  const pool = database?.pool as pg.Pool;
  let app: FastifyInstance;
  let f: Fixture;
  let worksheetId: string;
  let productRoot: string;
  let locationRoot: string;
  let timeRoot: string;
  let leafProduct: string;
  let leafLocation: string;
  let leafWeek: string;
  let leafCells = 0;

  const send = async (edits: object[]) => {
    const started = performance.now();
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/cells',
      payload: { scenarioId: f.scenarioId, worksheetId, edits },
    });
    const elapsed = performance.now() - started;

    expect(response.statusCode).toBe(200);
    return { elapsed, body: response.json() as { applied: unknown[]; rejected: unknown[] } };
  };

  const aggregate = async (product: string, location: string, period: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: f.scenarioId,
        worksheetId,
        rows: [{ members: { [f.productId]: product, [f.locationId]: location } }],
        slicers: {},
        measureIds: [f.unitsId],
        periodIds: [period],
      },
    });
    return (response.json() as { values: (number | null)[][][] }).values[0]?.[0]?.[0] ?? null;
  };

  beforeAll(async () => {
    f = await buildFixture(pool, 'EB_');
    // Open the whole horizon, so the big spread is not split by closed weeks.
    await pool.query(
      `UPDATE member SET status = 'open' WHERE dimension_id = $1 AND status = 'closed'`,
      [f.timeDimensionId],
    );
    const bulkMembers = async (dimensionId: string, parent: string, level: string, count: number) =>
      pool.query(
        `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order)
         SELECT $1::bigint, 'EB' || $1::text || '_' || n, 'Member ' || n, $2::bigint, $3::bigint, 100 + n
           FROM generate_series(1, $4::int) AS n`,
        [dimensionId, parent, level, count],
      );
    await bulkMembers(f.productId, f.categoryIds[0] as string, f.productLevelIds[1] as string, 75);
    const siteLevel = await one(pool, `SELECT level_id::text AS v FROM member WHERE id = $1`, [
      f.locationLeaves[0],
    ]);
    const region = await one(pool, `SELECT parent_id::text AS v FROM member WHERE id = $1`, [
      f.locationLeaves[0],
    ]);
    await bulkMembers(f.locationId, region, siteLevel, 75);
    await pool.query(
      `INSERT INTO intersection (cube_id, member_ids)
       SELECT $1, ARRAY[p.id, l.id]
         FROM member p CROSS JOIN member l
        WHERE p.dimension_id = $2 AND p.is_leaf AND l.dimension_id = $3 AND l.is_leaf
       ON CONFLICT DO NOTHING`,
      [f.cubeId, f.productId, f.locationId],
    );
    const weeks = await pool.query<{ id: string }>(
      `SELECT m.id::text FROM member m JOIN dimension_level l ON l.id = m.level_id
        WHERE m.dimension_id = $1 AND l.depth = 3 ORDER BY m.sort_order`,
      [f.timeDimensionId],
    );
    const inserted = await pool.query(
      `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
       SELECT $1, $2, i.id, w, 10, 1
         FROM intersection i CROSS JOIN unnest($4::bigint[]) AS w WHERE i.cube_id = $3`,
      [f.scenarioId, f.unitsId, f.cubeId, weeks.rows.map((row) => row.id)],
    );
    leafCells = inserted.rowCount ?? 0;
    await pool.query('UPDATE scenario_version SET version = 1 WHERE scenario_id = $1', [
      f.scenarioId,
    ]);

    const root = (dimensionId: string) =>
      one(pool, 'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL', [
        dimensionId,
      ]);
    productRoot = await root(f.productId);
    locationRoot = await root(f.locationId);
    timeRoot = await root(f.timeDimensionId);
    leafProduct = f.productLeaves[0] as string;
    leafLocation = f.locationLeaves[0] as string;
    leafWeek = weeks.rows[10]?.id as string;
    worksheetId = (
      await f.service.createWorksheet(ACTOR, {
        name: 'EB sheet',
        rowDimensionIds: [f.productId, f.locationId],
        slicerDimensionIds: [],
        measureIds: [f.unitsId],
        horizon: {
          startPeriodId: weeks.rows[0]?.id as string,
          endPeriodId: weeks.rows[weeks.rows.length - 1]?.id as string,
        },
        defaultView: { rowDepths: { [f.productId]: 1, [f.locationId]: 1 }, timeDepth: 1 },
        hideNonDimensionedMeasures: false,
      })
    ).data.id;
    app = buildApp(
      {},
      {
        pool,
        cubes: new CubeRegistry({ pool, store: new InMemorySnapshotStore(), maxScenarios: 2 }),
      },
    );
    await app.ready();
    // Load the cube once, so the timings are of edits and not of the first load.
    await aggregate(productRoot, locationRoot, timeRoot);
  });

  afterAll(async () => {
    await app?.close();
    await database?.drop();
  });

  it('applies a leaf edit within the budget (p95)', async () => {
    const samples: number[] = [];
    let current = 10;
    for (let run = 0; run < 40; run += 1) {
      const next = current + 1;
      const { elapsed, body } = await send([
        {
          members: { [f.productId]: leafProduct, [f.locationId]: leafLocation },
          measureId: f.unitsId,
          periodId: leafWeek,
          value: next,
          expectedValue: current,
        },
      ]);
      expect(body.applied).toHaveLength(1);
      current = next;
      samples.push(elapsed);
    }
    const result = p95(samples);
    console.info(`leaf edit p95 ${result.toFixed(1)} ms over ${samples.length} edits`);
    recordResult(
      'leaf_edit_p95',
      result,
      `${samples.length} edits, ${leafCells} leaf cells in the cube`,
    );
    expect(result).toBeLessThanOrEqual(LEAF_EDIT_P95_BUDGET_MS);
  });

  it('spreads an edit over more than 500k leaf cells within the budget (p95)', async () => {
    expect(leafCells).toBeGreaterThan(500_000);
    const samples: number[] = [];
    for (let run = 0; run < 8; run += 1) {
      const current = await aggregate(productRoot, locationRoot, timeRoot);
      const target = Math.round((current as number) * 1.01);
      const { elapsed, body } = await send([
        {
          members: { [f.productId]: productRoot, [f.locationId]: locationRoot },
          measureId: f.unitsId,
          periodId: timeRoot,
          value: target,
          expectedValue: current,
        },
      ]);
      expect(body.rejected).toEqual([]);
      expect(body.applied).toHaveLength(1);
      expect(await aggregate(productRoot, locationRoot, timeRoot)).toBe(target);
      samples.push(elapsed);
    }
    const result = p95(samples);
    console.info(
      `spread over ${leafCells} leaf cells: p95 ${result.toFixed(0)} ms, samples ${samples
        .map((s) => s.toFixed(0))
        .join(', ')} ms`,
    );
    recordResult('spread_500k_p95', result, `${leafCells} leaf cells, ${samples.length} edits`);
    expect(result).toBeLessThanOrEqual(SPREAD_500K_P95_BUDGET_MS);
  });
});
