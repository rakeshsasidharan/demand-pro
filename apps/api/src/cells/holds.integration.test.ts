import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import {
  CellEditResultSchema,
  CellHistoryResultSchema,
  CellQueryResultSchema,
  HoldResultSchema,
  type CellEditRequest,
  type HoldRequest,
} from '@demandpro/domain';
import { generateKeyPairSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { registerAuthorization } from '../auth/authorization';
import { registerSessionAuth } from '../auth/session_auth';
import { loadScenarioCube } from '../cube';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { copyScenario } from '../model/scenarios';
import { ACTOR, UNITS_FORMAT, buildFixture, one, type Fixture } from '../model/test_support';
import { CubeRegistry, InMemorySnapshotStore } from '../snapshot';
import { HoldService } from './hold_service';
import { CellRequestError } from './errors';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const database: TestDatabase | undefined = await createTestDatabase();

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ORIGIN = 'https://demandpro.example.dev';

describe.skipIf(database === undefined)('cell holds (D23)', () => {
  const pool = database?.pool as NonNullable<typeof database>['pool'];
  let app: FastifyInstance;
  let registry: CubeRegistry;
  let f: Fixture;
  let worksheetId: string;
  let otherWorksheetId: string;
  let averageId: string;
  let readOnlyId: string;
  let overrideId: string;
  let weeks: string[];
  let month: string;
  let productRoot: string;
  let locationRoot: string;
  let a1: string;
  let a2: string;
  let b1: string;
  let s1: string;
  let s2: string;

  const headers = (role: 'planner' | 'admin' = 'planner') => ({
    cookie: `${SESSION_COOKIE}=${signSessionToken(privatePem, { email: `${role}@example.test`, role })}`,
    [CSRF_HEADER]: '1',
    origin: ORIGIN,
  });

  const members = (product: string, location: string) => ({
    [f.productId]: product,
    [f.locationId]: location,
  });

  const cell = (
    product: string,
    location: string,
    periodId: string,
    measureId = f.unitsId,
  ): HoldRequest['cells'][number] => ({ members: members(product, location), measureId, periodId });

  const postHolds = (
    cells: HoldRequest['cells'],
    held: boolean,
    extra: Partial<HoldRequest> = {},
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/holds',
      headers: headers(),
      payload: { scenarioId: f.scenarioId, worksheetId, cells, held, ...extra },
    });

  const setHeld = async (cells: HoldRequest['cells'], held: boolean) => {
    const response = await postHolds(cells, held);
    expect(response.statusCode).toBe(200);
    return HoldResultSchema.parse(response.json());
  };

  const patch = async (edits: CellEditRequest['edits']) => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/cells',
      headers: headers(),
      payload: { scenarioId: f.scenarioId, worksheetId, edits },
    });
    expect(response.statusCode).toBe(200);
    return CellEditResultSchema.parse(response.json());
  };

  const edit = (
    product: string,
    location: string,
    periodId: string,
    value: number | null,
    expectedValue: number | null,
    measureId = f.unitsId,
  ): CellEditRequest['edits'][number] => ({
    members: members(product, location),
    measureId,
    periodId,
    value,
    expectedValue,
  });

  const query = async (
    product: string,
    location: string,
    period: string,
    scenarioId = f.scenarioId,
    measureId = f.unitsId,
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      headers: headers(),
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

  const stored = async (product: string, location: string, week: string, measureId = f.unitsId) =>
    Number(
      await one(
        pool,
        `SELECT pv.value::text AS v FROM planning_value pv JOIN intersection i ON i.id = pv.intersection_id
          WHERE pv.scenario_id = $1 AND pv.measure_id = $2 AND pv.period_id = $3
            AND i.member_ids = ARRAY[$4::bigint, $5::bigint]`,
        [f.scenarioId, measureId, week, product, location],
      ),
    );

  const holdRows = async (scenarioId = f.scenarioId) =>
    one<number>(pool, 'SELECT count(*)::int AS v FROM cell_hold WHERE scenario_id = $1', [
      scenarioId,
    ]);

  const scenarioVersion = async (scenarioId = f.scenarioId) =>
    Number(
      await one(pool, 'SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1', [
        scenarioId,
      ]),
    );

  /** Clears the scenario's holds the way a restore would: rows deleted, versions bumped. */
  const releaseAll = async () => {
    await pool.query('DELETE FROM cell_hold WHERE scenario_id = $1', [f.scenarioId]);
    await pool.query(
      'UPDATE scenario_version SET version = version + 1, holds_version = version + 1 WHERE scenario_id = $1',
      [f.scenarioId],
    );
  };

  beforeAll(async () => {
    f = await buildFixture(pool, 'HD_');
    await f.service.updateTimeConfiguration(ACTOR, {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2025,
      horizonEndYear: 2026,
      closedThrough: '2025-01-12',
    });
    weeks = (
      await pool.query<{ id: string }>(
        `SELECT m.id::text FROM member m JOIN dimension_level l ON l.id = m.level_id
          WHERE m.dimension_id = $1 AND l.depth = 3 ORDER BY m.sort_order LIMIT 12`,
        [f.timeDimensionId],
      )
    ).rows.map((row) => row.id);
    month = await one(pool, 'SELECT parent_id::text AS v FROM member WHERE id = $1', [weeks[4]]);
    averageId = (
      await f.service.createMeasure(ACTOR, {
        code: 'HD_AVG',
        name: 'Average price',
        cubeId: f.cubeId,
        aggregation: { default: 'average' },
        editable: true,
        numberFormat: UNITS_FORMAT,
      })
    ).data.id;
    readOnlyId = (
      await f.service.createMeasure(ACTOR, {
        code: 'HD_RO',
        name: 'Read only',
        cubeId: f.cubeId,
        aggregation: { default: 'sum' },
        editable: false,
        numberFormat: UNITS_FORMAT,
      })
    ).data.id;
    const baselineId = (
      await f.service.createMeasure(ACTOR, {
        code: 'HD_BASE',
        name: 'Baseline',
        cubeId: f.cubeId,
        aggregation: { default: 'sum' },
        editable: false,
        numberFormat: UNITS_FORMAT,
      })
    ).data.id;
    overrideId = (
      await f.service.createMeasure(ACTOR, {
        code: 'HD_OVR',
        name: 'Override',
        cubeId: f.cubeId,
        aggregation: { default: 'sum' },
        editable: true,
        override: { baselineMeasureId: baselineId },
        numberFormat: UNITS_FORMAT,
      })
    ).data.id;
    // Weeks 0-9 carry 10 in every cell of every measure; weeks 0-1 are closed.
    for (const measureId of [f.unitsId, averageId, baselineId]) {
      await pool.query(
        `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
         SELECT $1, $2, i.id, w, 10, 1 FROM intersection i CROSS JOIN unnest($4::bigint[]) AS w
          WHERE i.cube_id = $3`,
        [f.scenarioId, measureId, f.cubeId, weeks.slice(0, 10)],
      );
    }
    await pool.query('UPDATE scenario_version SET version = 1 WHERE scenario_id = $1', [
      f.scenarioId,
    ]);
    const sheet = (name: string, measureIds: string[]) =>
      f.service
        .createWorksheet(ACTOR, {
          name,
          rowDimensionIds: [f.productId, f.locationId],
          slicerDimensionIds: [],
          measureIds,
          horizon: { startPeriodId: weeks[0] as string, endPeriodId: weeks[9] as string },
          defaultView: { rowDepths: { [f.productId]: 1, [f.locationId]: 1 }, timeDepth: 1 },
          hideNonDimensionedMeasures: false,
        })
        .then((created) => created.data.id);
    worksheetId = await sheet('HD sheet', [
      f.unitsId,
      averageId,
      readOnlyId,
      baselineId,
      overrideId,
    ]);
    otherWorksheetId = await sheet('HD other sheet', [f.unitsId]);
    const root = (dimensionId: string) =>
      one(pool, 'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL', [
        dimensionId,
      ]);
    productRoot = await root(f.productId);
    locationRoot = await root(f.locationId);
    [a1, a2, b1] = f.productLeaves as [string, string, string];
    [s1, s2] = f.locationLeaves as [string, string];

    registry = new CubeRegistry({ pool, store: new InMemorySnapshotStore() });
    app = buildApp(
      {},
      { pool, cubes: registry, resolveUser: (request) => request.sessionUser?.email },
    );
    registerSessionAuth(app, { mode: 'session', publicKeyPem: publicPem, appOrigin: ORIGIN });
    registerAuthorization(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await database?.drop();
  });

  describe('holding and releasing', () => {
    it('holds every open leaf under an aggregate and reports the flags', async () => {
      const before = await scenarioVersion();
      const result = await setHeld([cell(productRoot, locationRoot, weeks[4] as string)], true);
      expect(result.results).toEqual([{ index: 0, leafCount: 6 }]);
      expect(result.versions.scenario).toBe(before + 1);
      expect(await scenarioVersion()).toBe(before + 1);
      expect(await holdRows()).toBe(6);
      const held = await pool.query<{ held_by: string }>(
        'SELECT DISTINCT held_by FROM cell_hold WHERE scenario_id = $1',
        [f.scenarioId],
      );
      expect(held.rows).toEqual([{ held_by: 'planner@example.test' }]);

      // A leaf and the aggregate above it are fully held; the month only partly (one week of it).
      expect(await query(a1, s1, weeks[4] as string)).toEqual({ value: 10, flags: 12 });
      expect(await query(productRoot, locationRoot, weeks[4] as string)).toEqual({
        value: 60,
        flags: 12,
      });
      expect((await query(productRoot, locationRoot, month)).flags).toBe(4);
      expect(await query(a1, s1, weeks[5] as string)).toEqual({ value: 10, flags: 0 });
      expect((await query(productRoot, locationRoot, weeks[5] as string)).flags).toBe(0);
    });

    it('releases every leaf under an aggregate', async () => {
      const result = await setHeld([cell(productRoot, locationRoot, weeks[4] as string)], false);
      expect(result.results).toEqual([{ index: 0, leafCount: 6 }]);
      expect(await holdRows()).toBe(0);
      expect(await query(productRoot, locationRoot, weeks[4] as string)).toEqual({
        value: 60,
        flags: 0,
      });
    });

    it('holds a sub-aggregate and flags the aggregate above it as partly held', async () => {
      await setHeld([cell(a1, locationRoot, weeks[4] as string)], true);
      expect(await holdRows()).toBe(2);
      expect((await query(productRoot, locationRoot, weeks[4] as string)).flags).toBe(4);
      expect((await query(a1, locationRoot, weeks[4] as string)).flags).toBe(12);
      expect((await query(a2, s1, weeks[4] as string)).flags).toBe(0);
      await releaseAll();
    });

    it('does nothing for a hold that changes no leaf: no version bump, no audit row', async () => {
      await setHeld([cell(a1, s1, weeks[4] as string)], true);
      const version = await scenarioVersion();
      const audit = await one<number>(
        pool,
        `SELECT count(*)::int AS v FROM edit_operation WHERE scenario_id = $1 AND method IN ('hold', 'release')`,
        [f.scenarioId],
      );
      const again = await setHeld([cell(a1, s1, weeks[4] as string)], true);
      expect(again.results).toEqual([{ index: 0, leafCount: 1 }]);
      expect(again.versions.scenario).toBe(version);
      const none = await setHeld([cell(a2, s2, weeks[4] as string)], false);
      expect(none.versions.scenario).toBe(version);
      expect(
        await one<number>(
          pool,
          `SELECT count(*)::int AS v FROM edit_operation WHERE scenario_id = $1 AND method IN ('hold', 'release')`,
          [f.scenarioId],
        ),
      ).toBe(audit);
      await releaseAll();
    });

    it('applies the cells in order, each seeing the ones before it', async () => {
      await setHeld(
        [cell(productRoot, locationRoot, weeks[4] as string), cell(a2, s1, weeks[4] as string)],
        true,
      );
      // The second cell was already held by the first: nothing changes for it.
      expect(await holdRows()).toBe(6);
      const response = await postHolds([cell(a1, locationRoot, weeks[4] as string)], false);
      expect(response.statusCode).toBe(200);
      expect(await holdRows()).toBe(4);
      await releaseAll();
    });

    it('cannot hold leaves of closed weeks', async () => {
      const version = await scenarioVersion();
      const closed = await setHeld([cell(productRoot, locationRoot, weeks[0] as string)], true);
      expect(closed.results).toEqual([{ index: 0, leafCount: 0 }]);
      expect(closed.versions.scenario).toBe(version);
      expect(await holdRows()).toBe(0);
      // A period spanning closed and open weeks holds only its open leaves.
      const firstMonth = await one(pool, 'SELECT parent_id::text AS v FROM member WHERE id = $1', [
        weeks[0],
      ]);
      const open = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM member m JOIN time_configuration t ON true
          WHERE m.parent_id = $1 AND m.status <> 'closed'`,
        [firstMonth],
      );
      const result = await setHeld([cell(a1, s1, firstMonth)], true);
      expect(result.results[0]?.leafCount).toBe(Number(open.rows[0]?.n));
      expect(await holdRows()).toBe(Number(open.rows[0]?.n));
      expect((await query(a1, s1, firstMonth)).flags).toBe(4);
      await releaseAll();
    });

    it('holds leaves of an override measure', async () => {
      await setHeld([cell(a1, s1, weeks[4] as string, overrideId)], true);
      expect((await query(a1, s1, weeks[4] as string, f.scenarioId, overrideId)).flags).toBe(12);
      await releaseAll();
    });
  });

  describe('validation', () => {
    it('lets planners hold and refuses a request without a session', async () => {
      const denied = await app.inject({
        method: 'POST',
        url: '/api/holds',
        payload: {
          scenarioId: f.scenarioId,
          worksheetId,
          cells: [cell(a1, s1, weeks[4] as string)],
          held: true,
        },
      });
      expect(denied.statusCode).toBe(401);
      expect((await postHolds([cell(a1, s1, weeks[4] as string)], true)).statusCode).toBe(200);
      await releaseAll();
    });

    it('answers 404 for an unknown measure, scenario or worksheet, and a measure outside the sheet', async () => {
      const unknownMeasure = await postHolds([cell(a1, s1, weeks[4] as string, '999999')], true);
      expect(unknownMeasure.statusCode).toBe(404);
      const unknownScenario = await postHolds([cell(a1, s1, weeks[4] as string)], true, {
        scenarioId: '999999',
      });
      expect(unknownScenario.statusCode).toBe(404);
      const unknownWorksheet = await postHolds([cell(a1, s1, weeks[4] as string)], true, {
        worksheetId: '999999',
      });
      expect(unknownWorksheet.statusCode).toBe(404);
      const outside = await postHolds([cell(a1, s1, weeks[4] as string, averageId)], true, {
        worksheetId: otherWorksheetId,
      });
      expect(outside.statusCode).toBe(404);
    });

    it('refuses read-only measures, unknown periods and members, and dimensions outside the sheet', async () => {
      const readOnly = await postHolds([cell(a1, s1, weeks[4] as string, readOnlyId)], true);
      expect(readOnly.statusCode).toBe(400);
      expect(readOnly.json()).toMatchObject({ error: { code: 'not_editable' } });
      const period = await postHolds([cell(a1, s1, '999999')], true);
      expect(period.statusCode).toBe(400);
      const member = await postHolds([cell('999999', s1, weeks[4] as string)], true);
      expect(member.statusCode).toBe(400);
      const dimension = await postHolds(
        [{ members: { '999999': a1 }, measureId: f.unitsId, periodId: weeks[4] as string }],
        true,
      );
      expect(dimension.statusCode).toBe(400);
      expect(await holdRows()).toBe(0);
    });

    it('refuses an empty request, more than 500 cells and unknown fields', async () => {
      expect((await postHolds([], true)).statusCode).toBe(400);
      const many = Array.from({ length: 501 }, () => cell(a1, s1, weeks[4] as string));
      const tooMany = await postHolds(many, true);
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json()).toMatchObject({ error: { code: 'validation_error' } });
      const exact = await postHolds(many.slice(0, 500), true);
      expect(exact.statusCode).toBe(200);
      await releaseAll();
      const unknown = await app.inject({
        method: 'POST',
        url: '/api/holds',
        headers: headers(),
        payload: {
          scenarioId: f.scenarioId,
          worksheetId,
          cells: [cell(a1, s1, weeks[4] as string)],
          held: true,
          extra: 1,
        },
      });
      expect(unknown.statusCode).toBe(400);
    });

    it('rejects a cell whose scope exceeds the leaf-cell cap, writing nothing', async () => {
      const service = new HoldService(pool, registry, { maxLeafCells: 3 });
      const request: HoldRequest = {
        scenarioId: f.scenarioId,
        worksheetId,
        cells: [cell(a1, s1, weeks[4] as string), cell(productRoot, locationRoot, month)],
        held: true,
      };
      await expect(service.setHeld(request)).rejects.toMatchObject({
        code: 'scope_too_large',
        statusCode: 400,
      });
      await expect(service.setHeld(request)).rejects.toBeInstanceOf(CellRequestError);
      expect(await holdRows()).toBe(0);
    });
  });

  describe('spreading around holds', () => {
    it('keeps held leaves and hits a sum target exactly', async () => {
      await setHeld([cell(a1, s1, weeks[4] as string)], true);
      const result = await patch([edit(productRoot, locationRoot, weeks[4] as string, 120, 60)]);
      expect(result.rejected).toEqual([]);
      expect(result.applied).toEqual([
        { index: 0, method: 'proportional', leafCount: 6, heldCount: 1, resultingValue: 120 },
      ]);
      expect(await stored(a1, s1, weeks[4] as string)).toBe(10);
      expect(await stored(a2, s1, weeks[4] as string)).toBe(22);
      expect(await stored(b1, s2, weeks[4] as string)).toBe(22);
      expect(await query(productRoot, locationRoot, weeks[4] as string)).toEqual({
        value: 120,
        flags: 4,
      });
      const audit = await pool.query<{ held_count: number }>(
        `SELECT held_count FROM edit_operation WHERE scenario_id = $1 AND method = 'proportional'`,
        [f.scenarioId],
      );
      expect(audit.rows).toEqual([{ held_count: 1 }]);
      await releaseAll();
    });

    it('rejects a non-sum spread over held leaves with held_in_scope', async () => {
      await setHeld([cell(a1, s1, weeks[4] as string, averageId)], true);
      const result = await patch([
        edit(productRoot, locationRoot, weeks[4] as string, 20, 10, averageId),
      ]);
      expect(result.applied).toEqual([]);
      expect(result.rejected).toMatchObject([{ index: 0, reason: 'held_in_scope' }]);
      await releaseAll();
    });

    it('rejects a sum spread over a scope that is entirely held', async () => {
      await setHeld([cell(a1, locationRoot, weeks[3] as string)], true);
      const result = await patch([edit(a1, locationRoot, weeks[3] as string, 40, 20)]);
      expect(result.rejected).toMatchObject([{ index: 0, reason: 'held_in_scope' }]);
      await releaseAll();
    });

    it('edits a held leaf directly and leaves its hold in place', async () => {
      await setHeld([cell(a1, s1, weeks[4] as string)], true);
      const result = await patch([edit(a1, s1, weeks[4] as string, 33, 10)]);
      expect(result.rejected).toEqual([]);
      expect(result.applied).toEqual([
        { index: 0, method: 'set', leafCount: 1, heldCount: 0, resultingValue: 33 },
      ]);
      expect(await stored(a1, s1, weeks[4] as string)).toBe(33);
      expect(await holdRows()).toBe(1);
      expect((await query(a1, s1, weeks[4] as string)).flags).toBe(12);
      await patch([edit(a1, s1, weeks[4] as string, 10, 33)]);
      await releaseAll();
    });

    it('reports held leaves in a dry run without writing', async () => {
      await setHeld([cell(a1, s1, weeks[5] as string)], true);
      const response = await app.inject({
        method: 'PATCH',
        url: '/api/cells',
        headers: headers(),
        payload: {
          scenarioId: f.scenarioId,
          worksheetId,
          edits: [edit(productRoot, locationRoot, weeks[5] as string, 120, 60)],
          dryRun: true,
        },
      });
      const result = CellEditResultSchema.parse(response.json());
      expect(result.applied).toMatchObject([{ heldCount: 1, resultingValue: 120 }]);
      expect(await stored(a2, s1, weeks[5] as string)).toBe(10);
      await releaseAll();
    });

    it('keeps the overrides of held leaves when clearing', async () => {
      const a = overrideId;
      const result = await patch([
        {
          ...edit(productRoot, locationRoot, weeks[6] as string, 120, 60, a),
          reasonCode: undefined,
        },
      ]);
      expect(result.rejected).toEqual([]);
      await setHeld([cell(a1, s1, weeks[6] as string, a)], true);
      const cleared = await patch([
        {
          ...edit(productRoot, locationRoot, weeks[6] as string, null, 120, a),
          clear: true,
        },
      ]);
      expect(cleared.applied).toMatchObject([{ method: 'clear', heldCount: 1 }]);
      expect(await stored(a1, s1, weeks[6] as string, a)).toBe(20);
      await releaseAll();
    });
  });

  describe('history', () => {
    it('lists holds and releases of a cell with their leaf counts', async () => {
      await setHeld([cell(a1, locationRoot, weeks[7] as string)], true);
      await setHeld([cell(a1, s1, weeks[7] as string)], false);
      const response = await app.inject({
        method: 'GET',
        url:
          `/api/cells/history?scenarioId=${f.scenarioId}&measureId=${f.unitsId}&periodId=${weeks[7]}` +
          `&members=${encodeURIComponent(JSON.stringify(members(a1, s1)))}`,
        headers: headers(),
      });
      expect(response.statusCode).toBe(200);
      const { entries } = CellHistoryResultSchema.parse(response.json());
      expect(entries.map((entry) => [entry.method, entry.leafCount, entry.user])).toEqual([
        ['release', 1, 'planner@example.test'],
        ['hold', 2, 'planner@example.test'],
      ]);
      await releaseAll();
    });
  });

  describe('consistency of the cube and the database', () => {
    const heldInDatabase = async (scenarioId = f.scenarioId) => {
      const loaded = await loadScenarioCube(pool, { cubeId: f.cubeId, scenarioId });
      return loaded.cube.heldCells();
    };

    it('keeps the held cube in step with the database after holds and releases', async () => {
      await setHeld([cell(productRoot, locationRoot, weeks[8] as string)], true);
      await setHeld([cell(a1, locationRoot, weeks[8] as string)], false);
      const held = (await registry.acquire({ cubeId: f.cubeId, scenarioId: f.scenarioId })).loaded;
      expect(held.cube.heldCells()).toEqual(await heldInDatabase());
      expect(held.cube.heldLeafCount(f.unitsId)).toBe(4);
      await releaseAll();
      await pool.query(
        'UPDATE scenario_version SET version = version + 1, holds_version = version + 1 WHERE scenario_id = $1',
        [f.scenarioId],
      );
    });

    it('lets another instance see holds and releases through catch-up', async () => {
      const other = new CubeRegistry({ pool, store: new InMemorySnapshotStore() });
      const target = { cubeId: f.cubeId, scenarioId: f.scenarioId };
      expect((await other.acquire(target)).loaded.cube.heldLeafCount(f.unitsId)).toBe(0);
      await setHeld([cell(a2, locationRoot, weeks[9] as string)], true);
      const afterHold = (await other.acquire(target)).loaded;
      expect(afterHold.cube.heldLeafCount(f.unitsId)).toBe(2);
      expect(afterHold.cube.heldCells()).toEqual(await heldInDatabase());
      await setHeld([cell(a2, s1, weeks[9] as string)], false);
      const afterRelease = (await other.acquire(target)).loaded;
      expect(afterRelease.cube.heldLeafCount(f.unitsId)).toBe(1);
      expect(afterRelease.cube.heldCells()).toEqual(await heldInDatabase());
      expect(afterRelease.cube.holdsVersion).toBe(await scenarioVersion());
      await releaseAll();
    });

    it('loads the holds when a cube is built from scratch', async () => {
      await setHeld([cell(b1, locationRoot, weeks[3] as string)], true);
      const fresh = new CubeRegistry({ pool, store: new InMemorySnapshotStore() });
      const loaded = (await fresh.acquire({ cubeId: f.cubeId, scenarioId: f.scenarioId })).loaded;
      expect(loaded.cube.heldLeafCount(f.unitsId)).toBe(2);
      await releaseAll();
    });
  });

  describe('scenario copy', () => {
    it('copies the holds with the values and starts at version 1', async () => {
      await setHeld(
        [cell(a1, s1, weeks[4] as string), cell(b1, locationRoot, weeks[5] as string)],
        true,
      );
      const client = await pool.connect();
      let copyId: string;
      try {
        await client.query('BEGIN');
        const outcome = await copyScenario(
          client as unknown as Parameters<typeof copyScenario>[0],
          f.scenarioId,
          { code: 'HD_COPY', name: 'HD copy' },
        );
        copyId = outcome.result.scenario.id;
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      expect(await holdRows(copyId)).toBe(3);
      expect(await holdRows()).toBe(3);
      expect(await query(a1, s1, weeks[4] as string, copyId)).toEqual({ value: 10, flags: 12 });
      expect((await query(b1, locationRoot, weeks[5] as string, copyId)).flags).toBe(12);
      expect((await query(a2, s1, weeks[4] as string, copyId)).flags).toBe(0);
      // A hold on the copy leaves the original alone.
      await pool.query(`DELETE FROM cell_hold WHERE scenario_id = $1 AND period_id = $2`, [
        copyId,
        weeks[4],
      ]);
      expect(await holdRows(copyId)).toBe(2);
      expect(await holdRows()).toBe(3);
      await releaseAll();
    });

    it('copies the holds of a scenario that has none and no values', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const emptySource = await client.query<{ id: string }>(
          `INSERT INTO scenario (code, name) VALUES ('HD_EMPTY', 'HD empty') RETURNING id::text`,
        );
        const outcome = await copyScenario(
          client as unknown as Parameters<typeof copyScenario>[0],
          emptySource.rows[0]?.id as string,
          { code: 'HD_EMPTY_COPY', name: 'HD empty copy' },
        );
        await client.query('COMMIT');
        expect(outcome.result.copiedValues).toBe(0);
        expect(await holdRows(outcome.result.scenario.id)).toBe(0);
        expect(await scenarioVersion(outcome.result.scenario.id)).toBe(0);
      } finally {
        client.release();
      }
    });
  });
});
