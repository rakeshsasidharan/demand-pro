import { CellEditResultSchema, ErrorEnvelopeSchema, type CellEditRequest } from '@demandpro/domain';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadScenarioCube } from '../cube';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { ACTOR, UNITS_FORMAT, buildFixture, one, type Fixture } from '../model/test_support';
import { CubeRegistry, InMemorySnapshotStore } from '../snapshot';
import { buildApp } from '../app';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const database: TestDatabase | undefined = await createTestDatabase();

interface Instance {
  readonly app: FastifyInstance;
  readonly cubes: CubeRegistry;
}

describe.skipIf(database === undefined)('PATCH /api/cells', () => {
  const pool = database?.pool as pg.Pool;
  let f: Fixture;
  let worksheetId: string;
  let readOnlyId: string;
  let weeks: string[];
  /** The month that contains the first weeks, and the leaf/aggregate members used by the tests. */
  let monthId: string;
  let productRoot: string;
  let locationRoot: string;
  let a1: string;
  let s1: string;
  let one_: Instance;
  let two: Instance;

  function instance(): Instance {
    const cubes = new CubeRegistry({ pool, store: new InMemorySnapshotStore(), maxScenarios: 4 });
    const app = buildApp(
      {},
      {
        pool,
        cubes,
        resolveUser: (request) =>
          typeof request.headers['x-test-user'] === 'string'
            ? request.headers['x-test-user']
            : undefined,
      },
    );
    return { app, cubes };
  }

  const patch = (app: FastifyInstance, body: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'PATCH', url: '/api/cells', payload: body as object, headers });

  const request = (edits: CellEditRequest['edits'], extra: Partial<CellEditRequest> = {}) => ({
    scenarioId: f.scenarioId,
    worksheetId,
    edits,
    ...extra,
  });

  const members = (product: string, location: string) => ({
    [f.productId]: product,
    [f.locationId]: location,
  });

  const edit = (
    product: string,
    location: string,
    periodId: string,
    value: number | null,
    expectedValue: number | null,
    measureId = f.unitsId,
  ) => ({ members: members(product, location), measureId, periodId, value, expectedValue });

  const query = async (app: FastifyInstance, product: string, location: string, period: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: f.scenarioId,
        worksheetId,
        rows: [{ members: members(product, location) }],
        slicers: {},
        measureIds: [f.unitsId],
        periodIds: [period],
      },
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as { values: (number | null)[][][] }).values[0]?.[0]?.[0] ?? null;
  };

  const stored = async (product: string, location: string, week: string) => {
    const result = await pool.query<{ value: string | null; version: string }>(
      `SELECT pv.value::text, pv.version::text FROM planning_value pv
         JOIN intersection i ON i.id = pv.intersection_id
        WHERE pv.scenario_id = $1 AND pv.measure_id = $2 AND pv.period_id = $3
          AND i.member_ids = ARRAY[$4::bigint, $5::bigint]`,
      [f.scenarioId, f.unitsId, week, product, location],
    );
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : { value: row.value === null ? null : Number(row.value), version: Number(row.version) };
  };

  const scenarioVersion = async () =>
    Number(
      await one(pool, 'SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1', [
        f.scenarioId,
      ]),
    );

  const auditRows = async () =>
    (
      await pool.query<{
        method: string;
        leaf_count: number;
        old_aggregate: string | null;
        new_aggregate: string | null;
        user: string | null;
        source: string;
        factor: string | null;
      }>(
        `SELECT method, leaf_count, old_aggregate::text, new_aggregate::text, "user", source, factor::text
           FROM edit_operation WHERE scenario_id = $1 ORDER BY id`,
        [f.scenarioId],
      )
    ).rows;

  const total = async (week: string) =>
    Number(
      await one(
        pool,
        `SELECT coalesce(sum(value), 0)::text AS v FROM planning_value
          WHERE scenario_id = $1 AND measure_id = $2 AND period_id = $3`,
        [f.scenarioId, f.unitsId, week],
      ),
    );

  /** Every cell of the in-memory cube equals a fresh load from the database. */
  async function expectCubeMatchesDatabase(target: Instance): Promise<void> {
    const entry = await target.cubes.acquire({ cubeId: f.cubeId, scenarioId: f.scenarioId });
    const fresh = await loadScenarioCube(pool, { cubeId: f.cubeId, scenarioId: f.scenarioId });
    expect(entry.loaded.version).toBe(fresh.version);
    for (const measureId of fresh.measures.map((measure) => measure.id)) {
      for (let row = 0; row < fresh.structure.rowCount; row += 1) {
        for (let week = 0; week < fresh.structure.weekCount; week += 1) {
          expect(entry.loaded.cube.baseValue(measureId, row, week)).toBe(
            fresh.cube.baseValue(measureId, row, week),
          );
        }
      }
    }
  }

  beforeAll(async () => {
    f = await buildFixture(pool, 'CE_');
    // Close only the first two weeks of 2025 (the fixture closes all of H1 by default).
    await f.service.updateTimeConfiguration(ACTOR, {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2025,
      horizonEndYear: 2026,
      closedThrough: '2025-01-12',
    });
    const timeWeeks = await pool.query<{ id: string; parent_id: string }>(
      `SELECT m.id::text, m.parent_id::text FROM member m JOIN dimension_level l ON l.id = m.level_id
        WHERE m.dimension_id = $1 AND l.depth = 3 ORDER BY m.sort_order LIMIT 12`,
      [f.timeDimensionId],
    );
    weeks = timeWeeks.rows.map((row) => row.id);
    monthId = timeWeeks.rows[0]?.parent_id as string;
    // Weeks 0-5 carry 10 in every cell (6 intersections); weeks 6-11 carry no data.
    f.weekIds = weeks.slice(0, 6);
    await pool.query(
      `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
       SELECT $1, $2, i.id, w, 10, 1 FROM intersection i CROSS JOIN unnest($4::bigint[]) AS w
        WHERE i.cube_id = $3`,
      [f.scenarioId, f.unitsId, f.cubeId, weeks.slice(0, 6)],
    );
    await pool.query('UPDATE scenario_version SET version = 1 WHERE scenario_id = $1', [
      f.scenarioId,
    ]);

    readOnlyId = await one(
      pool,
      `INSERT INTO measure (code, name, cube_id, aggregation, editable, number_format)
       VALUES ('CE_RO', 'Read only', $1, '{"default":"sum"}'::jsonb, false, $2::jsonb) RETURNING id::text AS v`,
      [f.cubeId, JSON.stringify(UNITS_FORMAT)],
    );
    worksheetId = (
      await f.service.createWorksheet(ACTOR, {
        name: 'CE sheet',
        rowDimensionIds: [f.productId, f.locationId],
        slicerDimensionIds: [],
        measureIds: [f.unitsId, readOnlyId],
        horizon: { startPeriodId: weeks[0] as string, endPeriodId: weeks[5] as string },
        defaultView: {
          rowDepths: { [f.productId]: 1, [f.locationId]: 1 },
          timeDepth: 1,
        },
        hideNonDimensionedMeasures: false,
      })
    ).data.id;

    const root = async (dimensionId: string) =>
      one(pool, 'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL', [
        dimensionId,
      ]);
    productRoot = await root(f.productId);
    locationRoot = await root(f.locationId);
    a1 = f.productLeaves[0] as string;
    s1 = f.locationLeaves[0] as string;
    one_ = instance();
    two = instance();
    await one_.app.ready();
    await two.app.ready();
  });

  afterAll(async () => {
    await one_.app.close();
    await two.app.close();
    await database?.drop();
  });

  it('sets a single leaf, stamps the version, audits it and shows it in the next query', async () => {
    const before = await scenarioVersion();
    const response = await patch(one_.app, request([edit(a1, s1, weeks[2] as string, 25, 10)]), {
      'x-test-user': 'planner@example.test',
    });
    expect(response.statusCode).toBe(200);
    const body = CellEditResultSchema.parse(response.json());
    expect(body.rejected).toEqual([]);
    expect(body.applied).toEqual([
      { index: 0, method: 'set', leafCount: 1, heldCount: 0, resultingValue: 25 },
    ]);
    expect(body.versions.scenario).toBe(before + 1);
    expect(await scenarioVersion()).toBe(before + 1);
    expect(await stored(a1, s1, weeks[2] as string)).toEqual({ value: 25, version: before + 1 });
    // The rest of the table is untouched.
    expect(await stored(a1, s1, weeks[3] as string)).toEqual({ value: 10, version: 1 });
    expect(await query(one_.app, a1, s1, weeks[2] as string)).toBe(25);
    expect(await query(one_.app, productRoot, locationRoot, weeks[2] as string)).toBe(75);

    const audit = await auditRows();
    expect(audit.at(-1)).toMatchObject({
      method: 'set',
      leaf_count: 1,
      user: 'planner@example.test',
      source: 'ui',
    });
    expect(Number(audit.at(-1)?.old_aggregate)).toBe(10);
    expect(Number(audit.at(-1)?.new_aggregate)).toBe(25);
    await expectCubeMatchesDatabase(one_);
  });

  it('spreads an aggregate proportionally and keeps the total exact', async () => {
    const week = weeks[3] as string;
    const response = await patch(
      one_.app,
      request([edit(productRoot, locationRoot, week, 121, 60)], { source: 'paste' }),
    );
    const body = CellEditResultSchema.parse(response.json());
    expect(body.applied).toEqual([
      { index: 0, method: 'proportional', leafCount: 6, heldCount: 0, resultingValue: 121 },
    ]);
    expect(await total(week)).toBe(121);
    expect(await query(one_.app, productRoot, locationRoot, week)).toBe(121);
    expect((await auditRows()).at(-1)).toMatchObject({
      method: 'proportional',
      leaf_count: 6,
      source: 'paste',
    });
    expect(Number((await auditRows()).at(-1)?.factor)).toBeCloseTo(121 / 60, 6);
    await expectCubeMatchesDatabase(one_);
  });

  it('uses the equal fallback on an empty scope and inserts the missing rows', async () => {
    const week = weeks[7] as string;
    expect(await stored(a1, s1, week)).toBeUndefined();
    const response = await patch(
      one_.app,
      request([edit(productRoot, locationRoot, week, 60, null)]),
    );
    const body = CellEditResultSchema.parse(response.json());
    expect(body.applied).toEqual([
      { index: 0, method: 'equal', leafCount: 6, heldCount: 0, resultingValue: 60 },
    ]);
    expect(await stored(a1, s1, week)).toMatchObject({ value: 10 });
    expect(await total(week)).toBe(60);
    const rows = await one(
      pool,
      'SELECT count(*)::text AS v FROM planning_value WHERE scenario_id = $1 AND period_id = $2',
      [f.scenarioId, week],
    );
    expect(Number(rows)).toBe(6);
    await expectCubeMatchesDatabase(one_);
  });

  it('keeps closed weeks locked: rejects a closed leaf and spreads over the open weeks only', async () => {
    const closed = weeks[0] as string;
    const rejectedResponse = await patch(one_.app, request([edit(a1, s1, closed, 99, 10)]));
    const rejected = CellEditResultSchema.parse(rejectedResponse.json());
    expect(rejected.applied).toEqual([]);
    expect(rejected.rejected[0]).toMatchObject({ index: 0, reason: 'locked_in_scope' });
    expect(await stored(a1, s1, closed)).toMatchObject({ value: 10, version: 1 });

    // The month holds closed and open weeks: only the open ones change, and the month hits the target.
    const monthBefore = await query(one_.app, productRoot, locationRoot, monthId);
    expect(monthBefore).not.toBeNull();
    const target = (monthBefore as number) + 60;
    const response = await patch(
      one_.app,
      request([edit(productRoot, locationRoot, monthId, target, monthBefore)]),
    );
    const body = CellEditResultSchema.parse(response.json());
    expect(body.rejected).toEqual([]);
    expect(body.applied[0]?.resultingValue).toBe(target);
    expect(await query(one_.app, productRoot, locationRoot, monthId)).toBe(target);
    expect(await total(closed)).toBe(60);
    expect(await total(weeks[1] as string)).toBe(60);
    await expectCubeMatchesDatabase(one_);
  });

  it('reports a conflict with the current value and changes nothing', async () => {
    const week = weeks[4] as string;
    const current = (await stored(a1, s1, week))?.value as number;
    const before = await scenarioVersion();
    const auditBefore = (await auditRows()).length;
    const response = await patch(one_.app, request([edit(a1, s1, week, 50, 9999)]));
    const body = CellEditResultSchema.parse(response.json());
    expect(body.applied).toEqual([]);
    expect(body.rejected).toEqual([
      expect.objectContaining({ index: 0, reason: 'conflict', currentValue: current }),
    ]);
    expect(body.versions.scenario).toBe(before);
    expect(await scenarioVersion()).toBe(before);
    expect((await auditRows()).length).toBe(auditBefore);
    expect(await stored(a1, s1, week)).toMatchObject({ value: current });
  });

  it('rejects a read-only measure and an unspreadable blank, per edit', async () => {
    const week = weeks[4] as string;
    const response = await patch(
      one_.app,
      request([
        edit(a1, s1, week, 5, 10, readOnlyId),
        edit(productRoot, locationRoot, week, null, 60),
      ]),
    );
    const body = CellEditResultSchema.parse(response.json());
    expect(body.applied).toEqual([]);
    expect(body.rejected.map((r) => [r.index, r.reason])).toEqual([
      [0, 'not_editable'],
      [1, 'validation'],
    ]);
  });

  it('applies an ordered overlapping batch where each edit sees the one before, and commits the valid ones', async () => {
    const week = weeks[5] as string;
    const other = f.productLeaves[1] as string;
    const response = await patch(
      one_.app,
      request([
        // 1. All × All 60 → 120 (every leaf 10 → 20)
        edit(productRoot, locationRoot, week, 120, 60),
        // 2. rejected: stale expected value (it is 20 now, not 10)
        edit(a1, s1, week, 7, 10),
        // 3. A1 × S1: 20 (set by edit 1) → 5; the expected value is what edit 1 produced
        edit(a1, s1, week, 5, 20),
        // 4. All × All again: 105 → 210, scaling the already-changed leaves
        edit(productRoot, locationRoot, week, 210, 105),
        // 5. another leaf, to the exact value edit 4 left it at
        edit(other, s1, week, 41, 40),
      ]),
    );
    const body = CellEditResultSchema.parse(response.json());
    expect(body.applied.map((a) => a.index)).toEqual([0, 2, 3, 4]);
    expect(body.rejected.map((r) => [r.index, r.reason, r.currentValue])).toEqual([
      [1, 'conflict', 20],
    ]);
    // Sequential application: 120, then A1×S1 = 5 (total 105), then ×2 to 210, then +1 on a leaf.
    expect(await stored(a1, s1, week)).toMatchObject({ value: 10 });
    expect(await stored(other, s1, week)).toMatchObject({ value: 41 });
    expect(await total(week)).toBe(211);
    await expectCubeMatchesDatabase(one_);
    // Every applied edit has its own audit row.
    expect((await auditRows()).slice(-4).map((row) => row.method)).toEqual([
      'proportional',
      'set',
      'proportional',
      'set',
    ]);
  });

  it('answers a dry run with the method and leaf count and writes nothing', async () => {
    const week = weeks[8] as string;
    const before = await scenarioVersion();
    const auditBefore = (await auditRows()).length;
    const response = await patch(
      one_.app,
      request([edit(productRoot, locationRoot, week, 600, null), edit(a1, s1, week, 5, 100)], {
        dryRun: true,
      }),
    );
    const body = CellEditResultSchema.parse(response.json());
    // The second edit sees the first one's result (100 per leaf), so its expected value matches.
    expect(body.applied).toEqual([
      { index: 0, method: 'equal', leafCount: 6, heldCount: 0, resultingValue: 600 },
      { index: 1, method: 'set', leafCount: 1, heldCount: 0, resultingValue: 5 },
    ]);
    expect(body.rejected).toEqual([]);
    expect(await scenarioVersion()).toBe(before);
    expect((await auditRows()).length).toBe(auditBefore);
    expect(await stored(a1, s1, week)).toBeUndefined();
    expect(await query(one_.app, productRoot, locationRoot, week)).toBeNull();
  });

  it('never loses an update across two instances: the stale writer gets a conflict', async () => {
    const week = weeks[9] as string;
    // Both instances load the cube.
    await query(one_.app, a1, s1, week);
    await query(two.app, a1, s1, week);
    const first = await patch(one_.app, request([edit(a1, s1, week, 11, null)]));
    expect(CellEditResultSchema.parse(first.json()).applied).toHaveLength(1);

    // Instance two still believes the cell is empty; catching up inside the lock shows 11.
    const stale = await patch(two.app, request([edit(a1, s1, week, 12, null)]));
    const staleBody = CellEditResultSchema.parse(stale.json());
    expect(staleBody.applied).toEqual([]);
    expect(staleBody.rejected[0]).toMatchObject({ reason: 'conflict', currentValue: 11 });
    expect(await stored(a1, s1, week)).toMatchObject({ value: 11 });
    await expectCubeMatchesDatabase(one_);
    await expectCubeMatchesDatabase(two);
  });

  it('serialises simultaneous edits from two instances to the same cell', async () => {
    const week = weeks[10] as string;
    const before = await scenarioVersion();
    const [x, y] = await Promise.all([
      patch(one_.app, request([edit(a1, s1, week, 31, null)])),
      patch(two.app, request([edit(a1, s1, week, 32, null)])),
    ]);
    const results = [x, y].map((r) => CellEditResultSchema.parse(r.json()));
    const winners = results.filter((r) => r.applied.length === 1);
    const losers = results.filter((r) => r.rejected.length === 1);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.rejected[0]?.reason).toBe('conflict');
    const finalValue = (await stored(a1, s1, week))?.value;
    expect([31, 32]).toContain(finalValue);
    expect(losers[0]?.rejected[0]?.currentValue).toBe(finalValue);
    expect(await scenarioVersion()).toBe(before + 1);
  });

  it('applies simultaneous edits to different cells from two instances, losing neither', async () => {
    const week = weeks[11] as string;
    const before = await scenarioVersion();
    const b1 = f.productLeaves[2] as string;
    const s2 = f.locationLeaves[1] as string;
    const [x, y] = await Promise.all([
      patch(one_.app, request([edit(a1, s2, week, 41, null)])),
      patch(two.app, request([edit(b1, s1, week, 42, null)])),
    ]);
    expect(CellEditResultSchema.parse(x.json()).applied).toHaveLength(1);
    expect(CellEditResultSchema.parse(y.json()).applied).toHaveLength(1);
    expect(await stored(a1, s2, week)).toMatchObject({ value: 41 });
    expect(await stored(b1, s1, week)).toMatchObject({ value: 42 });
    expect(await scenarioVersion()).toBe(before + 2);
    await expectCubeMatchesDatabase(one_);
    await expectCubeMatchesDatabase(two);
  });

  it('rejects malformed and unknown requests as a whole', async () => {
    const empty = await patch(one_.app, request([]));
    expect(empty.statusCode).toBe(400);
    expect(ErrorEnvelopeSchema.parse(empty.json()).error.code).toBe('validation_error');

    const noScenario = await patch(one_.app, {
      ...request([edit(a1, s1, weeks[2] as string, 1, 1)]),
      scenarioId: '999999',
    });
    expect(noScenario.statusCode).toBe(404);

    const noWorksheet = await patch(one_.app, {
      ...request([edit(a1, s1, weeks[2] as string, 1, 1)]),
      worksheetId: '999999',
    });
    expect(noWorksheet.statusCode).toBe(404);

    const badMeasure = await patch(
      one_.app,
      request([edit(a1, s1, weeks[2] as string, 1, 1, '999999')]),
    );
    expect(badMeasure.statusCode).toBe(400);

    const badDimension = await patch(
      one_.app,
      request([
        {
          members: { [f.timeDimensionId]: weeks[2] as string },
          measureId: f.unitsId,
          periodId: weeks[2] as string,
          value: 1,
          expectedValue: 1,
        },
      ]),
    );
    expect(badDimension.statusCode).toBe(400);

    const badPeriod = await patch(one_.app, request([edit(a1, s1, '999999999', 1, 1)]));
    expect(badPeriod.statusCode).toBe(400);
    expect(await scenarioVersion()).toBeGreaterThan(1);
  });

  it('leaves nothing behind when a batch fails midway', async () => {
    const before = await scenarioVersion();
    const auditBefore = (await auditRows()).length;
    const current = (await stored(a1, s1, weeks[4] as string))?.value as number;
    const response = await patch(
      one_.app,
      request([edit(a1, s1, weeks[4] as string, 77, current), edit(a1, s1, '999999999', 1, 1)]),
    );
    expect(response.statusCode).toBe(400);
    expect(await scenarioVersion()).toBe(before);
    expect((await auditRows()).length).toBe(auditBefore);
    expect(await stored(a1, s1, weeks[4] as string)).toMatchObject({ value: current });
    // The first edit's change did not leak into the in-memory cube either.
    expect(await query(one_.app, a1, s1, weeks[4] as string)).toBe(current);
    await expectCubeMatchesDatabase(one_);
  });
});
