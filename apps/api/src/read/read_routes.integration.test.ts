import {
  HealthResponseSchema,
  IntersectionsResponseSchema,
  MembersResponseSchema,
  ModelResponseSchema,
  VersionsSchema,
  WorksheetResponseSchema,
  WorksheetsResponseSchema,
  decodeIntersections,
} from '@demandpro/domain';
import { buildDimensionIndex } from '@demandpro/hierarchy';
import type { FastifyInstance } from 'fastify';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { ACTOR, buildFixture, modelVersion, type Fixture } from '../model/test_support';
import { createDatabaseHealthProbe } from './health';

const database: TestDatabase | undefined = await createTestDatabase();

describe.skipIf(database === undefined)('read routes', () => {
  const pool = database?.pool as NonNullable<typeof database>['pool'];
  let app: FastifyInstance;
  let fixture: Fixture;
  let worksheetId: string;
  let cubeLoaded = true;

  beforeAll(async () => {
    fixture = await buildFixture(pool, 'RD_');
    const created = await fixture.service.createWorksheet(ACTOR, {
      name: 'RD sheet',
      rowDimensionIds: [fixture.productId, fixture.locationId],
      slicerDimensionIds: [],
      measureIds: [fixture.unitsId],
      horizon: {
        startPeriodId: fixture.weekIds[0] as string,
        endPeriodId: fixture.weekIds[5] as string,
      },
      defaultView: {
        rowDepths: { [fixture.productId]: 1, [fixture.locationId]: 1 },
        timeDepth: 1,
      },
      hideNonDimensionedMeasures: false,
    });
    worksheetId = created.data.id;
    app = buildApp(
      {},
      { pool, health: createDatabaseHealthProbe(pool, { isCubeLoaded: () => cubeLoaded }) },
    );
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await database?.drop();
  });

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'identity', ...headers } });

  describe('GET /api/health', () => {
    it('is 200 ok when the database is reachable and the cube is loaded', async () => {
      const response = await get('/api/health');
      expect(response.statusCode).toBe(200);
      expect(HealthResponseSchema.parse(response.json())).toEqual({ status: 'ok' });
    });

    it('is 503 resuming while the cube loads', async () => {
      cubeLoaded = false;
      try {
        const response = await get('/api/health');
        expect(response.statusCode).toBe(503);
        expect(HealthResponseSchema.parse(response.json())).toEqual({ status: 'resuming' });
      } finally {
        cubeLoaded = true;
      }
    });
  });

  describe('GET /api/model', () => {
    it('returns the model, validated against the contracts, with an ETag', async () => {
      const response = await get('/api/model');
      expect(response.statusCode).toBe(200);
      const body = ModelResponseSchema.parse(response.json());
      expect(body.modelVersion).toBe(await modelVersion(pool));
      expect(body.dimensions.map((d) => d.id)).toEqual(
        expect.arrayContaining([fixture.productId, fixture.locationId, fixture.timeDimensionId]),
      );
      expect(body.dimensions[0]?.kind).toBe('time');
      expect(body.cubes.find((c) => c.id === fixture.cubeId)?.dimensionIds).toEqual([
        fixture.productId,
        fixture.locationId,
      ]);
      expect(body.measures.map((m) => m.id)).toContain(fixture.unitsId);
      expect(body.scenarios.map((s) => s.id)).toContain(fixture.scenarioId);
      expect(body.timeConfiguration?.type).toBe('gregorian_iso');
      expect(response.headers['etag']).toMatch(/^"m\d+-model"$/);
      expect(response.headers['cache-control']).toBe('private, no-cache');
    });

    it('returns 304 for an unchanged model and 200 with a new ETag after a change', async () => {
      const first = await get('/api/model');
      const etag = first.headers['etag'] as string;

      const unchanged = await get('/api/model', { 'if-none-match': etag });
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.body).toBe('');

      await fixture.service.createScenario(ACTOR, { code: 'RD_NEW', name: 'RD new scenario' });
      const changed = await get('/api/model', { 'if-none-match': etag });
      expect(changed.statusCode).toBe(200);
      expect(changed.headers['etag']).not.toBe(etag);
      expect(ModelResponseSchema.parse(changed.json()).scenarios.map((s) => s.code)).toContain(
        'RD_NEW',
      );
    });
  });

  describe('GET /api/dimensions/:id/members', () => {
    it('returns compact columnar members in id order', async () => {
      const response = await get(`/api/dimensions/${fixture.productId}/members`);
      expect(response.statusCode).toBe(200);
      const body = MembersResponseSchema.parse(response.json());
      expect(body.dimensionId).toBe(fixture.productId);
      // The root, 2 categories and 3 products.
      expect(body.members.ids).toHaveLength(6);
      expect(body.members.parentIndex.filter((p) => p === -1)).toHaveLength(1);
      expect(body.members.levelIndex[0]).toBe(0);
      expect(body.members.ids).toEqual(expect.arrayContaining(fixture.productLeaves));
      expect(body.members.isLeaf.filter(Boolean)).toHaveLength(fixture.productLeaves.length);
      expect(response.headers['etag']).toMatch(/^"m\d+-dimension-\d+"$/);
    });

    it('describes periods of the time dimension with dates and status', async () => {
      const response = await get(`/api/dimensions/${fixture.timeDimensionId}/members`);
      const body = MembersResponseSchema.parse(response.json());
      const attributes = body.members.attributes;
      expect(attributes?.['startDate']).toHaveLength(body.members.ids.length);
      const week = body.members.ids.indexOf(fixture.weekIds[0] as string);
      expect(attributes?.['startDate']?.[week]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(['open', 'closed']).toContain(attributes?.['status']?.[week]);
    });

    it('answers 304 to a matching If-None-Match', async () => {
      const url = `/api/dimensions/${fixture.productId}/members`;
      const etag = (await get(url)).headers['etag'] as string;
      expect((await get(url, { 'if-none-match': etag })).statusCode).toBe(304);
    });

    it('is 404 for an unknown dimension and 400 for a malformed id', async () => {
      const missing = await get('/api/dimensions/999999/members');
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBeDefined();
      expect((await get('/api/dimensions/x/members')).statusCode).toBe(400);
    });
  });

  describe('GET /api/cubes/:id/intersections', () => {
    it('returns base64 Int32 leaf positions that agree with the members payloads', async () => {
      const response = await get(`/api/cubes/${fixture.cubeId}/intersections`);
      expect(response.statusCode).toBe(200);
      const body = IntersectionsResponseSchema.parse(response.json());
      expect(body.dimensionIds).toEqual([fixture.productId, fixture.locationId]);
      expect(body.intersections.stride).toBe(2);
      // 3 products × 2 sites.
      expect(body.intersections.count).toBe(6);

      const positions = decodeIntersections(body.intersections);
      const indexes = await Promise.all(
        body.dimensionIds.map(async (id) => {
          const members = MembersResponseSchema.parse(
            (await get(`/api/dimensions/${id}/members`)).json(),
          );
          return buildDimensionIndex(members.members);
        }),
      );
      const stored = await pool.query<{ member_ids: string[] }>(
        'SELECT member_ids FROM intersection WHERE cube_id = $1 ORDER BY id',
        [fixture.cubeId],
      );
      stored.rows.forEach((row, i) => {
        row.member_ids.forEach((memberId, d) => {
          const index = indexes[d];
          const member = index?.idToIndex.get(String(memberId)) as number;
          expect(positions[i * 2 + d]).toBe(index?.leafLo[member]);
        });
      });
    });

    it('is 404 for an unknown cube and supports conditional requests', async () => {
      expect((await get('/api/cubes/999999/intersections')).statusCode).toBe(404);
      const url = `/api/cubes/${fixture.cubeId}/intersections`;
      const etag = (await get(url)).headers['etag'] as string;
      expect((await get(url, { 'if-none-match': etag })).statusCode).toBe(304);
    });
  });

  describe('worksheets', () => {
    it('lists worksheet definitions', async () => {
      const response = await get('/api/worksheets');
      expect(response.statusCode).toBe(200);
      const body = WorksheetsResponseSchema.parse(response.json());
      expect(body.worksheets.map((w) => w.id)).toContain(worksheetId);
      expect(
        (await get('/api/worksheets', { 'if-none-match': response.headers['etag'] as string }))
          .statusCode,
      ).toBe(304);
    });

    it('returns one worksheet, or 404', async () => {
      const response = await get(`/api/worksheets/${worksheetId}`);
      const body = WorksheetResponseSchema.parse(response.json());
      expect(body.worksheet.name).toBe('RD sheet');
      expect(body.worksheet.measureIds).toEqual([fixture.unitsId]);
      expect((await get('/api/worksheets/999999')).statusCode).toBe(404);
    });
  });

  describe('GET /api/versions', () => {
    it('returns the model and scenario versions and is never cached', async () => {
      await pool.query('UPDATE scenario_version SET version = 7 WHERE scenario_id = $1', [
        fixture.scenarioId,
      ]);
      const response = await get(`/api/versions?scenarioId=${fixture.scenarioId}`);
      expect(response.statusCode).toBe(200);
      expect(VersionsSchema.parse(response.json())).toEqual({
        model: await modelVersion(pool),
        scenario: 7,
      });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['etag']).toBeUndefined();
    });

    it('is 400 without a scenarioId and 404 for an unknown scenario', async () => {
      expect((await get('/api/versions')).statusCode).toBe(400);
      expect((await get('/api/versions?scenarioId=999999')).statusCode).toBe(404);
    });
  });

  describe('compression', () => {
    it('gzips large responses for clients that accept it', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/model',
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-encoding']).toBe('gzip');
      expect(
        ModelResponseSchema.safeParse(JSON.parse(gunzipSync(response.rawPayload).toString()))
          .success,
      ).toBe(true);
    });

    it('prefers brotli when offered', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/model',
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(response.headers['content-encoding']).toBe('br');
    });
  });
});
