import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import {
  CellEditResultSchema,
  CellHistoryResultSchema,
  CellQueryResultSchema,
  type CellEditRequest,
} from '@demandpro/domain';
import { generateKeyPairSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { registerAuthorization } from '../auth/authorization';
import { registerSessionAuth } from '../auth/session_auth';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { ModelValidationError } from '../model/errors';
import { copyScenario } from '../model/scenarios';
import { ACTOR, UNITS_FORMAT, buildFixture, one, type Fixture } from '../model/test_support';
import { CubeRegistry, InMemorySnapshotStore } from '../snapshot';
import { loadScenarioCube } from '../cube';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const database: TestDatabase | undefined = await createTestDatabase();

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ORIGIN = 'https://demandpro.example.dev';

describe.skipIf(database === undefined)('override measures and reasons', () => {
  const pool = database?.pool as NonNullable<typeof database>['pool'];
  let app: FastifyInstance;
  let f: Fixture;
  let baselineId: string;
  let overrideId: string;
  let worksheetId: string;
  let weeks: string[];
  let productRoot: string;
  let locationRoot: string;
  let a1: string;
  let a2: string;
  let s1: string;

  const headers = (role: 'planner' | 'admin') => ({
    cookie: `${SESSION_COOKIE}=${signSessionToken(privatePem, { email: `${role}@example.test`, role })}`,
    [CSRF_HEADER]: '1',
    origin: ORIGIN,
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
    extra: Partial<CellEditRequest['edits'][number]> = {},
  ): CellEditRequest['edits'][number] => ({
    members: members(product, location),
    measureId: overrideId,
    periodId,
    value,
    expectedValue,
    ...extra,
  });

  const patch = async (edits: CellEditRequest['edits'], extra: Partial<CellEditRequest> = {}) => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/cells',
      headers: headers('planner'),
      payload: { scenarioId: f.scenarioId, worksheetId, edits, ...extra },
    });
    expect(response.statusCode).toBe(200);
    return CellEditResultSchema.parse(response.json());
  };

  const query = async (
    product: string,
    location: string,
    period: string,
    scenarioId = f.scenarioId,
    measureId = overrideId,
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      headers: headers('planner'),
      payload: {
        scenarioId,
        worksheetId,
        rows: [{ members: members(product, location) }],
        slicers: {},
        measureIds: [measureId],
        periodIds: [period],
      },
    });
    expect(response.statusCode).toBe(200);
    const body = CellQueryResultSchema.parse(response.json());
    return { value: body.values[0]?.[0]?.[0], flags: body.cellFlags[0]?.[0]?.[0] };
  };

  const storedOverride = async (product: string, location: string, week: string) => {
    const result = await pool.query<{ value: string | null }>(
      `SELECT pv.value::text FROM planning_value pv JOIN intersection i ON i.id = pv.intersection_id
        WHERE pv.scenario_id = $1 AND pv.measure_id = $2 AND pv.period_id = $3
          AND i.member_ids = ARRAY[$4::bigint, $5::bigint]`,
      [f.scenarioId, overrideId, week, product, location],
    );
    return result.rows.length === 0
      ? 'missing'
      : result.rows[0]?.value === null
        ? null
        : Number(result.rows[0]?.value);
  };

  const createReason = async (code: string, name = code) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/override-reasons',
      headers: headers('admin'),
      payload: { code, name },
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { data: { id: string } }).data.id;
  };

  beforeAll(async () => {
    f = await buildFixture(pool, 'OV_');
    await f.service.updateTimeConfiguration(ACTOR, {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2025,
      horizonEndYear: 2026,
      closedThrough: '2025-01-12',
    });
    const timeWeeks = await pool.query<{ id: string }>(
      `SELECT m.id::text FROM member m JOIN dimension_level l ON l.id = m.level_id
        WHERE m.dimension_id = $1 AND l.depth = 3 ORDER BY m.sort_order LIMIT 12`,
      [f.timeDimensionId],
    );
    weeks = timeWeeks.rows.map((row) => row.id);

    baselineId = (
      await f.service.createMeasure(ACTOR, {
        code: 'OV_STAT',
        name: 'Statistical forecast',
        cubeId: f.cubeId,
        aggregation: { default: 'sum' },
        editable: false,
        numberFormat: UNITS_FORMAT,
      })
    ).data.id;
    overrideId = (
      await f.service.createMeasure(ACTOR, {
        code: 'OV_CONS',
        name: 'Consensus forecast',
        cubeId: f.cubeId,
        aggregation: { default: 'sum' },
        editable: true,
        override: { baselineMeasureId: baselineId, reasonRequiredAbovePct: 10 },
        numberFormat: { ...UNITS_FORMAT, decimals: 2 },
      })
    ).data.id;
    // Weeks 4-9 (open) carry a baseline of 10 in every cell; weeks 0-1 are closed.
    await pool.query(
      `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
       SELECT $1, $2, i.id, w, 10, 1 FROM intersection i CROSS JOIN unnest($4::bigint[]) AS w
        WHERE i.cube_id = $3`,
      [f.scenarioId, baselineId, f.cubeId, weeks.slice(0, 10)],
    );
    await pool.query('UPDATE scenario_version SET version = 1 WHERE scenario_id = $1', [
      f.scenarioId,
    ]);
    worksheetId = (
      await f.service.createWorksheet(ACTOR, {
        name: 'OV sheet',
        rowDimensionIds: [f.productId, f.locationId],
        slicerDimensionIds: [],
        measureIds: [baselineId, overrideId],
        horizon: { startPeriodId: weeks[0] as string, endPeriodId: weeks[9] as string },
        defaultView: {
          rowDepths: { [f.productId]: 1, [f.locationId]: 1 },
          timeDepth: 1,
        },
        hideNonDimensionedMeasures: false,
      })
    ).data.id;
    const root = (dimensionId: string) =>
      one(pool, 'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL', [
        dimensionId,
      ]);
    productRoot = await root(f.productId);
    locationRoot = await root(f.locationId);
    a1 = f.productLeaves[0] as string;
    a2 = f.productLeaves[1] as string;
    s1 = f.locationLeaves[0] as string;

    app = buildApp(
      {},
      {
        pool,
        cubes: new CubeRegistry({ pool, store: new InMemorySnapshotStore() }),
        resolveUser: (request) => request.sessionUser?.email,
      },
    );
    registerSessionAuth(app, { mode: 'session', publicKeyPem: publicPem, appOrigin: ORIGIN });
    registerAuthorization(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await database?.drop();
  });

  describe('measure administration', () => {
    const create = (override: unknown, extra: Record<string, unknown> = {}) =>
      f.service.createMeasure(ACTOR, {
        code: `OV_BAD_${Math.random().toString(36).slice(2, 8)}`,
        name: 'Bad override',
        cubeId: f.cubeId,
        aggregation: { default: 'sum' },
        editable: true,
        numberFormat: UNITS_FORMAT,
        override,
        ...extra,
      } as Parameters<typeof f.service.createMeasure>[1]);

    it('stores and returns the override definition', async () => {
      const measures = await pool.query<{ override: unknown }>(
        'SELECT override FROM measure WHERE id = $1',
        [overrideId],
      );
      expect(measures.rows[0]?.override).toEqual({
        baselineMeasureId: baselineId,
        reasonRequiredAbovePct: 10,
      });
    });

    it('rejects a baseline from another cube', async () => {
      const other = (
        await f.service.createCube(ACTOR, {
          code: 'OV_OTHER',
          name: 'Other',
          dimensionIds: [f.productId],
        })
      ).data;
      const foreign = (
        await f.service.createMeasure(ACTOR, {
          code: 'OV_FOREIGN',
          name: 'Foreign',
          cubeId: other.id,
          aggregation: { default: 'sum' },
          numberFormat: UNITS_FORMAT,
        })
      ).data;
      await expect(create({ baselineMeasureId: foreign.id })).rejects.toThrow(/is not in cube/);
    });

    it('rejects an unknown baseline, itself, an editable baseline and an override as baseline', async () => {
      await expect(create({ baselineMeasureId: '999999' })).rejects.toThrow(ModelValidationError);
      await expect(create({ baselineMeasureId: f.unitsId })).rejects.toThrow(/must be read-only/);
      await expect(create({ baselineMeasureId: overrideId })).rejects.toThrow(
        /must be read-only|itself an override/,
      );
    });

    it('rejects a baseline with other aggregation rules', async () => {
      const average = (
        await f.service.createMeasure(ACTOR, {
          code: 'OV_AVG',
          name: 'Average baseline',
          cubeId: f.cubeId,
          aggregation: { default: 'average' },
          editable: false,
          numberFormat: UNITS_FORMAT,
        })
      ).data;
      await expect(create({ baselineMeasureId: average.id })).rejects.toThrow(
        /same aggregation rules/,
      );
    });

    it('rejects an override measure that is not editable and a non-positive threshold', async () => {
      await expect(create({ baselineMeasureId: baselineId }, { editable: false })).rejects.toThrow(
        /must be editable/,
      );
      await expect(
        create({ baselineMeasureId: baselineId, reasonRequiredAbovePct: 0 }),
      ).rejects.toThrow();
    });

    it('keeps a baseline read-only and in place while a measure overrides it', async () => {
      await expect(f.service.updateMeasure(ACTOR, baselineId, { editable: true })).rejects.toThrow(
        /overrides this measure: .*must be read-only/,
      );
      await expect(f.service.deleteMeasure(ACTOR, baselineId)).rejects.toMatchObject({
        details: {
          blocking: expect.arrayContaining([expect.objectContaining({ kind: 'override_measure' })]),
        },
      });
    });
  });

  describe('values, flags and edits', () => {
    it('shows the baseline until a leaf is overridden, and flags nothing', async () => {
      const cell = await query(a1, s1, weeks[4] as string);
      expect(cell).toEqual({ value: 10, flags: 0 });
      const total = await query(productRoot, locationRoot, weeks[4] as string);
      expect(total).toEqual({ value: 60, flags: 0 });
    });

    it('overrides a leaf, reports flags 3 for the leaf and 1 for its aggregates', async () => {
      const reason = await createReason('PROMO');
      const result = await patch([
        edit(a1, s1, weeks[4] as string, 12, 10, { reasonCode: 'PROMO', note: 'Spring promotion' }),
      ]);
      expect(result.rejected).toEqual([]);
      expect(result.applied).toEqual([
        { index: 0, method: 'set', leafCount: 1, heldCount: 0, resultingValue: 12 },
      ]);
      expect(reason).toMatch(/^\d+$/);
      expect(await storedOverride(a1, s1, weeks[4] as string)).toBe(12);
      expect(await query(a1, s1, weeks[4] as string)).toEqual({ value: 12, flags: 3 });
      expect(await query(productRoot, locationRoot, weeks[4] as string)).toEqual({
        value: 62,
        flags: 1,
      });
      // The baseline measure is untouched.
      expect(await query(a1, s1, weeks[4] as string, f.scenarioId, baselineId)).toEqual({
        value: 10,
        flags: 0,
      });
    });

    it('requires a reason at the threshold, for an empty cell, and rejects unknown or inactive ones', async () => {
      const result = await patch([
        edit(a2, s1, weeks[5] as string, 20, 10),
        edit(a2, s1, weeks[5] as string, 20, 10, { reasonCode: 'NOPE' }),
        edit(a2, s1, weeks[5] as string, 10.5, 10),
      ]);
      expect(result.rejected.map((r) => [r.index, r.reason])).toEqual([
        [0, 'reason_required'],
        [1, 'unknown_reason'],
      ]);
      // 5% is below the 10% threshold: no reason needed, and the override is written.
      expect(result.applied).toHaveLength(1);
      expect(await storedOverride(a2, s1, weeks[5] as string)).toBe(10.5);

      // An empty cell (week 11 has no baseline) always needs a reason.
      const empty = await patch([edit(a2, s1, weeks[11] as string, 3, null)]);
      expect(empty.rejected).toMatchObject([{ index: 0, reason: 'reason_required' }]);

      const inactive = await createReason('OLDCODE');
      await app.inject({
        method: 'PATCH',
        url: `/api/admin/override-reasons/${inactive}`,
        headers: headers('admin'),
        payload: { active: false },
      });
      const retired = await patch([
        edit(a2, s1, weeks[5] as string, 20, 10.5, { reasonCode: 'OLDCODE' }),
      ]);
      expect(retired.rejected).toMatchObject([{ index: 0, reason: 'unknown_reason' }]);
    });

    it('applies the reason threshold on the exact boundary', async () => {
      // Week 6 baseline is 10: exactly +10% reaches the threshold, +9.9% does not.
      const boundary = await patch([edit(a1, s1, weeks[6] as string, 11, 10)]);
      expect(boundary.rejected).toMatchObject([{ reason: 'reason_required' }]);
      const below = await patch([edit(a1, s1, weeks[6] as string, 10.99, 10)]);
      expect(below.rejected).toEqual([]);
    });

    it('rejects a note over 500 characters', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/api/cells',
        headers: headers('planner'),
        payload: {
          scenarioId: f.scenarioId,
          worksheetId,
          edits: [edit(a1, s1, weeks[7] as string, 10, 10, { note: 'x'.repeat(501) })],
        },
      });
      expect(response.statusCode).toBe(400);
    });

    it('spreads a dry run over effective values without writing', async () => {
      const before = await query(productRoot, locationRoot, weeks[4] as string);
      const result = await patch(
        [edit(productRoot, locationRoot, weeks[4] as string, 124, 62, { reasonCode: 'PROMO' })],
        { dryRun: true },
      );
      expect(result.applied).toEqual([
        { index: 0, method: 'proportional', leafCount: 6, heldCount: 0, resultingValue: 124 },
      ]);
      expect(await query(productRoot, locationRoot, weeks[4] as string)).toEqual(before);
    });

    it('spreads over effective values and leaves every changed leaf overridden', async () => {
      const result = await patch([
        edit(productRoot, locationRoot, weeks[4] as string, 124, 62, { reasonCode: 'PROMO' }),
      ]);
      expect(result.rejected).toEqual([]);
      expect(await query(productRoot, locationRoot, weeks[4] as string)).toEqual({
        value: 124,
        flags: 3,
      });
      // The overridden leaf had 12 and doubles; the others had the baseline 10 and double.
      expect(await storedOverride(a1, s1, weeks[4] as string)).toBe(24);
      expect(await storedOverride(a2, s1, weeks[4] as string)).toBe(20);
    });

    it('clears overrides, writes a clear audit row and restores the baseline', async () => {
      const result = await patch([
        edit(productRoot, locationRoot, weeks[4] as string, null, 124, { clear: true }),
      ]);
      expect(result.rejected).toEqual([]);
      expect(result.applied).toEqual([
        { index: 0, method: 'clear', leafCount: 6, heldCount: 0, resultingValue: 60 },
      ]);
      expect(await storedOverride(a1, s1, weeks[4] as string)).toBeNull();
      expect(await query(productRoot, locationRoot, weeks[4] as string)).toEqual({
        value: 60,
        flags: 0,
      });
      const audit = await pool.query<{ method: string; leaf_count: number }>(
        `SELECT method, leaf_count FROM edit_operation WHERE scenario_id = $1 AND method = 'clear'`,
        [f.scenarioId],
      );
      expect(audit.rows).toEqual([{ method: 'clear', leaf_count: 6 }]);
    });

    it('keeps the overrides of closed weeks when clearing', async () => {
      const closedWeek = weeks[1] as string;
      // Closed weeks cannot be edited, so seed one directly the way an import would.
      await pool.query(
        `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
         SELECT $1, $2, i.id, $3, 77, 2 FROM intersection i
          WHERE i.cube_id = $4 AND i.member_ids = ARRAY[$5::bigint, $6::bigint]`,
        [f.scenarioId, overrideId, closedWeek, f.cubeId, a1, s1],
      );
      await pool.query('UPDATE scenario_version SET version = 2 WHERE scenario_id = $1', [
        f.scenarioId,
      ]);
      const view = await query(productRoot, locationRoot, closedWeek);
      const result = await patch([
        edit(productRoot, locationRoot, closedWeek, null, view.value as number, { clear: true }),
      ]);
      expect(result.rejected).toEqual([]);
      expect(await storedOverride(a1, s1, closedWeek)).toBe(77);
    });

    it('rejects clear on a measure without overrides and a stale expected value', async () => {
      const readOnly = await patch([
        edit(a1, s1, weeks[4] as string, null, 10, { clear: true, measureId: baselineId }),
        edit(a1, s1, weeks[4] as string, null, 999, { clear: true }),
      ]);
      expect(readOnly.rejected.map((r) => [r.index, r.reason])).toEqual([
        [0, 'not_editable'],
        [1, 'conflict'],
      ]);
    });

    it('lets a baseline change flow through to leaves without an override', async () => {
      await patch([edit(a1, s1, weeks[8] as string, 10.5, 10)]);
      const next =
        Number(
          await one(
            pool,
            'SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1',
            [f.scenarioId],
          ),
        ) + 1;
      // A baseline import: A1×S1 (overridden) and A2×S1 (not) both get a new baseline.
      await pool.query(
        `UPDATE planning_value pv SET value = 50, version = $5
           FROM intersection i
          WHERE pv.scenario_id = $1 AND pv.measure_id = $2 AND pv.period_id = $3
            AND i.id = pv.intersection_id
            AND i.member_ids[2] = $4::bigint AND i.member_ids[1] = ANY ($6::bigint[])`,
        [f.scenarioId, baselineId, weeks[8], s1, next, [a1, a2]],
      );
      await pool.query('UPDATE scenario_version SET version = $2 WHERE scenario_id = $1', [
        f.scenarioId,
        next,
      ]);
      expect((await query(a1, s1, weeks[8] as string)).value).toBe(10.5);
      expect((await query(a1, s1, weeks[8] as string, f.scenarioId, baselineId)).value).toBe(50);
      expect(await query(a2, s1, weeks[8] as string)).toEqual({ value: 50, flags: 0 });
    });

    it('matches a cube loaded from the database', async () => {
      const entry = await loadScenarioCube(pool, { cubeId: f.cubeId, scenarioId: f.scenarioId });
      const row = 0;
      const cube = entry.cube;
      expect(cube.isOverrideMeasure(overrideId)).toBe(true);
      const stored = cube.baseValue(overrideId, row, 6);
      expect(cube.effectiveValue(overrideId, row, 6)).toBe(
        stored ?? cube.baseValue(baselineId, row, 6),
      );
    });
  });

  describe('history', () => {
    const history = async (
      product: string,
      location: string,
      period: string,
      extra = '',
      role: 'planner' | 'admin' = 'planner',
    ) => {
      const response = await app.inject({
        method: 'GET',
        url:
          `/api/cells/history?scenarioId=${f.scenarioId}&measureId=${overrideId}&periodId=${period}` +
          `&members=${encodeURIComponent(JSON.stringify(members(product, location)))}${extra}`,
        headers: headers(role),
      });
      return response;
    };

    it('returns overlapping operations newest first with reason name and note', async () => {
      const response = await history(a1, s1, weeks[4] as string);
      expect(response.statusCode).toBe(200);
      const { entries } = CellHistoryResultSchema.parse(response.json());
      expect(entries.map((e) => e.method)).toEqual(['clear', 'proportional', 'set']);
      expect(entries[2]).toMatchObject({
        user: 'planner@example.test',
        reasonCode: 'PROMO',
        reasonName: 'PROMO',
        note: 'Spring promotion',
        newAggregate: 12,
        leafCount: 1,
      });
      const times = entries.map((e) => Date.parse(e.at));
      expect(times).toEqual([...times].sort((a, b) => b - a));
    });

    it('includes operations on an enclosing scope and skips disjoint ones', async () => {
      const sibling = await history(a2, s1, weeks[11] as string);
      expect(CellHistoryResultSchema.parse(sibling.json()).entries).toEqual([]);
      const total = await history(productRoot, locationRoot, weeks[4] as string);
      expect(CellHistoryResultSchema.parse(total.json()).entries.length).toBeGreaterThanOrEqual(3);
    });

    it('caps the result by limit and validates the query', async () => {
      const limited = await history(productRoot, locationRoot, weeks[4] as string, '&limit=2');
      expect(CellHistoryResultSchema.parse(limited.json()).entries).toHaveLength(2);
      expect((await history(a1, s1, weeks[4] as string, '&limit=101')).statusCode).toBe(400);
      expect((await history(a1, s1, '999999999')).statusCode).toBe(400);
      const unknownMeasure = await app.inject({
        method: 'GET',
        url: `/api/cells/history?scenarioId=${f.scenarioId}&measureId=999999&periodId=${weeks[4]}`,
        headers: headers('planner'),
      });
      expect(unknownMeasure.statusCode).toBe(404);
    });
  });

  describe('override reasons', () => {
    it('lists active reasons for planners, in order', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/override-reasons',
        headers: headers('planner'),
      });
      expect(response.statusCode).toBe(200);
      const { reasons } = response.json() as { reasons: Array<{ code: string; active: boolean }> };
      expect(reasons.map((r) => r.code)).toEqual(['PROMO']);
    });

    it('lets only admins manage reasons, never deletes, and keeps codes unique', async () => {
      for (const [method, url] of [
        ['POST', '/api/admin/override-reasons'],
        ['PATCH', '/api/admin/override-reasons/1'],
        ['GET', '/api/admin/override-reasons'],
      ] as const) {
        const denied = await app.inject({
          method,
          url,
          headers: headers('planner'),
          payload: { code: 'X', name: 'X', active: true },
        });
        expect(denied.statusCode).toBe(403);
      }
      const duplicate = await app.inject({
        method: 'POST',
        url: '/api/admin/override-reasons',
        headers: headers('admin'),
        payload: { code: 'PROMO', name: 'Again' },
      });
      expect(duplicate.statusCode).toBe(409);
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/admin/override-reasons',
        headers: headers('admin'),
        payload: { code: 'has space', name: 'Bad' },
      });
      expect(invalid.statusCode).toBe(400);
      const missing = await app.inject({
        method: 'PATCH',
        url: '/api/admin/override-reasons/999999',
        headers: headers('admin'),
        payload: { name: 'Nope' },
      });
      expect(missing.statusCode).toBe(404);
      const del = await app.inject({
        method: 'DELETE',
        url: '/api/admin/override-reasons/1',
        headers: headers('admin'),
      });
      expect(del.statusCode).toBe(404);
    });

    it('renames and reorders reasons, and an inactive code leaves the picker but stays on history', async () => {
      const list = (await app
        .inject({
          method: 'GET',
          url: '/api/admin/override-reasons',
          headers: headers('admin'),
        })
        .then((r) => r.json())) as {
        reasons: Array<{ id: string; code: string; active: boolean }>;
      };
      expect(list.reasons.map((r) => r.code)).toEqual(['PROMO', 'OLDCODE']);
      const promo = list.reasons[0] as { id: string };
      const patchResponse = await app.inject({
        method: 'PATCH',
        url: `/api/admin/override-reasons/${promo.id}`,
        headers: headers('admin'),
        payload: { name: 'Promotion', sortOrder: 5 },
      });
      expect(patchResponse.json()).toMatchObject({
        data: { code: 'PROMO', name: 'Promotion', sortOrder: 5 },
      });
      const picker = (await app
        .inject({
          method: 'GET',
          url: '/api/override-reasons',
          headers: headers('planner'),
        })
        .then((r) => r.json())) as { reasons: Array<{ code: string }> };
      expect(picker.reasons.map((r) => r.code)).toEqual(['PROMO']);
    });
  });

  describe('scenario copy', () => {
    it('carries overrides along with the other values', async () => {
      const client = await pool.connect();
      let copyId: string;
      try {
        await client.query('BEGIN');
        const outcome = await copyScenario(
          client as unknown as Parameters<typeof copyScenario>[0],
          f.scenarioId,
          { code: 'OV_COPY', name: 'OV copy' },
        );
        copyId = outcome.result.scenario.id;
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const value = async (scenarioId: string) =>
        one(
          pool,
          `SELECT pv.value::text AS v FROM planning_value pv JOIN intersection i ON i.id = pv.intersection_id
            WHERE pv.scenario_id = $1 AND pv.measure_id = $2 AND pv.period_id = $3
              AND i.member_ids = ARRAY[$4::bigint, $5::bigint]`,
          [scenarioId, overrideId, weeks[8], a1, s1],
        );
      expect(await value(copyId)).toBe(await value(f.scenarioId));
      const copied = await query(a1, s1, weeks[8] as string, copyId);
      expect(copied).toEqual({ value: 10.5, flags: 3 });
    });
  });
});
