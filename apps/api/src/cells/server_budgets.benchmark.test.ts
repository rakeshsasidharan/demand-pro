import { performance } from 'node:perf_hooks';
import { recordResult, percentile95 } from '@demandpro/bench';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { buildFixture, one, ACTOR, type Fixture } from '../model/test_support';
import { CubeRegistry, InMemorySnapshotStore, writeSnapshot } from '../snapshot';

/**
 * Tech spec §12 server budgets on the benchmark model: 250 products × 200 locations = 50k
 * intersections, one measure, two years of weeks. Covers the metadata payload, `cells/query`
 * per viewport (cached and cold), spread edits of up to 10k leaf cells, the cold start (snapshot
 * load plus catch-up) and model change to fresh snapshot. The leaf edit and 500k spread live in
 * `cell_edit.benchmark.test.ts`. Run with `pnpm test:bench` against PostgreSQL
 * (DEMANDPRO_TEST_DATABASE_URL or Docker).
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const PRODUCTS = 250;
const LOCATIONS = 200;
const VIEWPORT_ROWS = 40;

vi.setConfig({ testTimeout: 1_800_000, hookTimeout: 1_800_000 });

const database: TestDatabase | undefined = enabled ? await createTestDatabase() : undefined;

describe.skipIf(!enabled || database === undefined)('server budgets benchmark', () => {
  const pool = database?.pool as pg.Pool;
  let app: FastifyInstance;
  let f: Fixture;
  let worksheetId: string;
  let weeks: string[] = [];
  let leafProducts: string[] = [];
  let leafLocations: string[] = [];
  let locationRoot: string;
  let intersectionCount = 0;
  const store = new InMemorySnapshotStore();

  const cellsQuery = async (rows: object[], periodIds: string[]) => {
    const started = performance.now();
    const response = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: f.scenarioId,
        worksheetId,
        rows,
        slicers: {},
        measureIds: [f.unitsId],
        periodIds,
      },
    });
    const elapsed = performance.now() - started;
    expect(response.statusCode).toBe(200);
    return elapsed;
  };

  const viewportRows = (from: number) =>
    leafProducts.slice(from, from + VIEWPORT_ROWS).map((product, index) => ({
      members: {
        [f.productId]: product,
        [f.locationId]: leafLocations[(from + index) % leafLocations.length] as string,
      },
    }));

  const newRegistry = () => new CubeRegistry({ pool, store, maxScenarios: 2 });

  beforeAll(async () => {
    f = await buildFixture(pool, 'SB_');
    await pool.query(
      `UPDATE member SET status = 'open' WHERE dimension_id = $1 AND status = 'closed'`,
      [f.timeDimensionId],
    );
    const bulkMembers = (dimensionId: string, parent: string, level: string, count: number) =>
      pool.query(
        `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order)
         SELECT $1::bigint, 'SB' || $1::text || '_' || n, 'Member ' || n, $2::bigint, $3::bigint, 100 + n
           FROM generate_series(1, $4::int) AS n`,
        [dimensionId, parent, level, count],
      );
    await bulkMembers(
      f.productId,
      f.categoryIds[0] as string,
      f.productLevelIds[1] as string,
      PRODUCTS,
    );
    const siteLevel = await one(pool, `SELECT level_id::text AS v FROM member WHERE id = $1`, [
      f.locationLeaves[0],
    ]);
    const region = await one(pool, `SELECT parent_id::text AS v FROM member WHERE id = $1`, [
      f.locationLeaves[0],
    ]);
    await bulkMembers(f.locationId, region, siteLevel, LOCATIONS);
    // Only the new leaves take part, so the intersection count is exactly PRODUCTS × LOCATIONS.
    await pool.query(`DELETE FROM intersection WHERE cube_id = $1`, [f.cubeId]);
    await pool.query(
      `INSERT INTO intersection (cube_id, member_ids)
       SELECT $1, ARRAY[p.id, l.id]
         FROM member p CROSS JOIN member l
        WHERE p.dimension_id = $2 AND p.is_leaf AND p.code ~ '^SB[0-9]'
          AND l.dimension_id = $3 AND l.is_leaf AND l.code ~ '^SB[0-9]'`,
      [f.cubeId, f.productId, f.locationId],
    );
    intersectionCount = Number(
      await one(pool, `SELECT count(*)::text AS v FROM intersection WHERE cube_id = $1`, [
        f.cubeId,
      ]),
    );
    const weekRows = await pool.query<{ id: string }>(
      `SELECT m.id::text FROM member m JOIN dimension_level l ON l.id = m.level_id
        WHERE m.dimension_id = $1 AND l.depth = 3 ORDER BY m.sort_order`,
      [f.timeDimensionId],
    );
    weeks = weekRows.rows.map((row) => row.id);
    await pool.query(
      `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
       SELECT $1, $2, i.id, w, 10, 1
         FROM intersection i CROSS JOIN unnest($4::bigint[]) AS w WHERE i.cube_id = $3`,
      [f.scenarioId, f.unitsId, f.cubeId, weeks],
    );
    await pool.query('UPDATE scenario_version SET version = 1 WHERE scenario_id = $1', [
      f.scenarioId,
    ]);
    const leaves = async (dimensionId: string) =>
      (
        await pool.query<{ id: string }>(
          `SELECT id::text FROM member WHERE dimension_id = $1 AND is_leaf AND code ~ '^SB[0-9]' ORDER BY id`,
          [dimensionId],
        )
      ).rows.map((row) => row.id);
    leafProducts = await leaves(f.productId);
    leafLocations = await leaves(f.locationId);
    const root = (dimensionId: string) =>
      one(pool, 'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL', [
        dimensionId,
      ]);
    locationRoot = await root(f.locationId);
    worksheetId = (
      await f.service.createWorksheet(ACTOR, {
        name: 'SB sheet',
        rowDimensionIds: [f.productId, f.locationId],
        slicerDimensionIds: [],
        measureIds: [f.unitsId],
        horizon: {
          startPeriodId: weeks[0] as string,
          endPeriodId: weeks[weeks.length - 1] as string,
        },
        defaultView: { rowDepths: { [f.productId]: 1, [f.locationId]: 1 }, timeDepth: 1 },
        hideNonDimensionedMeasures: false,
      })
    ).data.id;
    app = buildApp({}, { pool, cubes: newRegistry() });
    await app.ready();
    // Load the cube once, so the timings are of queries and not of the first load.
    await cellsQuery(viewportRows(0), weeks.slice(0, 1));
  });

  afterAll(async () => {
    await app?.close();
    await database?.drop();
  });

  it('has the benchmark size', () => {
    expect(intersectionCount).toBe(PRODUCTS * LOCATIONS);
    expect(weeks.length).toBeGreaterThanOrEqual(104);
  });

  it('keeps the compressed metadata payload within the budget', async () => {
    let total = 0;
    const requests = [
      `/api/dimensions/${f.productId}/members`,
      `/api/dimensions/${f.locationId}/members`,
      `/api/dimensions/${f.timeDimensionId}/members`,
      `/api/cubes/${f.cubeId}/intersections`,
    ];
    for (const url of requests) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(response.statusCode).toBe(200);
      total += response.rawPayload.length;
    }
    recordResult('metadata_payload', total, `${intersectionCount} intersections, br/gzip`);
    expect(total).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('answers a viewport within the cached budget (p95)', async () => {
    const rows = viewportRows(0);
    const periods = weeks.slice(0, 26);
    await cellsQuery(rows, periods); // fills the aggregate caches
    const samples: number[] = [];
    for (let run = 0; run < 60; run += 1) {
      samples.push(await cellsQuery(rows, periods));
    }
    const result = percentile95(samples);
    recordResult(
      'cells_query_cached_p95',
      result,
      `${VIEWPORT_ROWS} rows × ${periods.length} weeks, ${samples.length} requests`,
    );
    expect(result).toBeLessThanOrEqual(50);
  });

  it('answers a viewport of uncached scopes within the cold budget (p95)', async () => {
    const samples: number[] = [];
    for (let run = 0; run < 40; run += 1) {
      // A different block of rows and weeks each time, so no scope has been computed before.
      const from = 40 + run * VIEWPORT_ROWS;
      const rows = viewportRows(from % (PRODUCTS - VIEWPORT_ROWS)).map((row) => ({
        members: { ...row.members, [f.locationId]: locationRoot },
      }));
      const start = (run * 2) % (weeks.length - 26);
      samples.push(await cellsQuery(rows, weeks.slice(start, start + 26)));
    }
    const result = percentile95(samples);
    recordResult(
      'cells_query_cold_p95',
      result,
      `${VIEWPORT_ROWS} aggregate rows × 26 weeks, ${samples.length} distinct viewports`,
    );
    expect(result).toBeLessThanOrEqual(150);
  });

  it('spreads a batch over up to 10k leaf cells within the budget (p95)', async () => {
    // Ten products at All locations over one month: about 10 × 200 × 4 = 8,000 leaf cells per
    // batch, applied in one ordered request.
    const months = await pool.query<{ id: string; weeks: string }>(
      `SELECT m.id::text, count(w.id)::text AS weeks
         FROM member m JOIN dimension_level l ON l.id = m.level_id
         JOIN member w ON w.parent_id = m.id
        WHERE m.dimension_id = $1 AND l.depth = 2
        GROUP BY m.id, m.sort_order ORDER BY m.sort_order LIMIT 12`,
      [f.timeDimensionId],
    );
    expect(months.rows.length).toBeGreaterThanOrEqual(8);
    const samples: number[] = [];
    let leafCells = 0;
    for (let run = 0; run < 8; run += 1) {
      const month = months.rows[run] as { id: string; weeks: string };
      const products = leafProducts.slice(run * 10, run * 10 + 10);
      const edits: object[] = [];
      for (const product of products) {
        const members = { [f.productId]: product, [f.locationId]: locationRoot };
        const queried = await app.inject({
          method: 'POST',
          url: '/api/cells/query',
          payload: {
            scenarioId: f.scenarioId,
            worksheetId,
            rows: [{ members }],
            slicers: {},
            measureIds: [f.unitsId],
            periodIds: [month.id],
          },
        });
        const current =
          (queried.json() as { values: (number | null)[][][] }).values[0]?.[0]?.[0] ?? 0;
        edits.push({
          members,
          measureId: f.unitsId,
          periodId: month.id,
          value: current + 100,
          expectedValue: current,
        });
      }
      leafCells = products.length * LOCATIONS * Number(month.weeks);
      const started = performance.now();
      const response = await app.inject({
        method: 'PATCH',
        url: '/api/cells',
        payload: { scenarioId: f.scenarioId, worksheetId, edits },
      });
      samples.push(performance.now() - started);
      expect(response.statusCode).toBe(200);
      const body = response.json() as { applied: unknown[]; rejected: unknown[] };
      expect(body.rejected).toEqual([]);
      expect(body.applied).toHaveLength(products.length);
      expect(leafCells).toBeLessThanOrEqual(10_000);
    }
    const result = percentile95(samples);
    recordResult(
      'spread_10k_p95',
      result,
      `one batch of 10 spreads, about ${leafCells} leaf cells, ${samples.length} batches`,
    );
    expect(result).toBeLessThanOrEqual(300);
  });

  it('writes a fresh snapshot within the model-change budget', async () => {
    const started = performance.now();
    const result = await writeSnapshot(pool, store, {
      cubeId: f.cubeId,
      scenarioId: f.scenarioId,
    });
    const elapsed = performance.now() - started;
    expect(result.written).toBe(true);
    recordResult(
      'model_change_snapshot',
      elapsed,
      `${intersectionCount} intersections × ${weeks.length} weeks, load from PostgreSQL, encode and put`,
    );
    expect(elapsed).toBeLessThanOrEqual(60_000);
  });

  it('cold-starts from the snapshot with a catch-up within the budget', async () => {
    // The snapshot is at the scenario version of the last test; this edit makes it one behind.
    const current = Number(
      await one(pool, `SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1`, [
        f.scenarioId,
      ]),
    );
    const leafMembers = {
      [f.productId]: leafProducts[0] as string,
      [f.locationId]: leafLocations[0] as string,
    };
    const queried = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: f.scenarioId,
        worksheetId,
        rows: [{ members: leafMembers }],
        slicers: {},
        measureIds: [f.unitsId],
        periodIds: [weeks[3]],
      },
    });
    const before =
      (queried.json() as { values: (number | null)[][][] }).values[0]?.[0]?.[0] ?? null;
    expect(before).not.toBeNull();
    const edited = await app.inject({
      method: 'PATCH',
      url: '/api/cells',
      payload: {
        scenarioId: f.scenarioId,
        worksheetId,
        edits: [
          {
            members: leafMembers,
            measureId: f.unitsId,
            periodId: weeks[3],
            value: 77,
            expectedValue: before,
          },
        ],
      },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(
      Number(
        await one(pool, `SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1`, [
          f.scenarioId,
        ]),
      ),
    ).toBeGreaterThan(current);

    const samples: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      // A new registry has nothing in memory: the state of a new Lambda instance.
      const registry = newRegistry();
      const started = performance.now();
      const entry = await registry.acquire({ cubeId: f.cubeId, scenarioId: f.scenarioId });
      samples.push(performance.now() - started);
      expect(entry.loaded.version).toBeGreaterThan(current);
    }
    const result = Math.max(...samples);
    recordResult(
      'cold_start',
      result,
      `snapshot load + catch-up of one edit, ${intersectionCount} intersections × ${weeks.length} weeks × 1 measure, worst of ${samples.length} (the snapshot grows with measures: see the snapshot benchmark for 5)`,
    );
    expect(result).toBeLessThanOrEqual(5000);
  });
});
