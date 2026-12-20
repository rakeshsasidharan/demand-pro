import { ErrorEnvelopeSchema } from '@demandpro/domain';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { adminModelRoutes } from './admin_routes';
import { buildFixture, one, service, UNITS_FORMAT, type Fixture } from './test_support';

const database: TestDatabase | undefined = await createTestDatabase();

interface Body {
  data?: Record<string, unknown> & { id?: string; levels?: Array<{ id: string }> };
  modelVersion?: number;
  error?: {
    code: string;
    message: string;
    details?: { blocking?: Array<Record<string, unknown>> };
  };
}

describe.skipIf(database === undefined)('admin routes', () => {
  const pool = database?.pool as NonNullable<typeof database>['pool'];
  let app: FastifyInstance;
  let fixture: Fixture;
  let counter = 0;
  const code = (prefix: string): string => `${prefix}${(counter += 1)}`;

  beforeAll(async () => {
    fixture = await buildFixture(pool, 'R_');
    app = Fastify();
    await app.register(adminModelRoutes, {
      service: service(pool),
      getActor: (request) => String(request.headers['x-test-user'] ?? 'nobody'),
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await database?.drop();
  });

  async function call(
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    payload?: unknown,
  ): Promise<{ status: number; body: Body }> {
    const response = await app.inject({
      method,
      url,
      headers: { 'x-test-user': 'ada@example.test' },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: response.statusCode, body: response.json<Body>() };
  }

  it('POST /api/admin/dimensions creates a dimension (201) and returns the new model version', async () => {
    const { status, body } = await call('POST', '/api/admin/dimensions', {
      code: code('CHANNEL'),
      name: 'Channel',
      levels: ['Group', 'Channel'],
    });
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ kind: 'standard', levels: [{ depth: 0 }, { depth: 1 }] });
    expect(body.modelVersion).toBe(
      Number(await one(pool, 'SELECT version::text AS v FROM model_version')),
    );
    expect(await one(pool, 'SELECT "user" AS v FROM model_change ORDER BY id DESC LIMIT 1')).toBe(
      'ada@example.test',
    );
  });

  it('PATCH and DELETE /api/admin/dimensions/:id', async () => {
    const created = await call('POST', '/api/admin/dimensions', {
      code: code('TEMP'),
      name: 'Temp',
      levels: ['L'],
    });
    const id = created.body.data?.id as string;
    const patched = await call('PATCH', `/api/admin/dimensions/${id}`, { name: 'Renamed' });
    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({ name: 'Renamed' });
    const deleted = await call('DELETE', `/api/admin/dimensions/${id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toBeNull();
    expect((await call('PATCH', `/api/admin/dimensions/${id}`, { name: 'x' })).status).toBe(404);
  });

  it('manages levels: POST, PATCH and DELETE …/levels', async () => {
    const created = await call('POST', '/api/admin/dimensions', {
      code: code('LVL'),
      name: 'Lvl',
      levels: ['A'],
    });
    const id = created.body.data?.id as string;
    const added = await call('POST', `/api/admin/dimensions/${id}/levels`, { name: 'B' });
    expect(added.status).toBe(201);
    const levelId = added.body.data?.levels?.[1]?.id as string;
    const renamed = await call('PATCH', `/api/admin/dimensions/${id}/levels/${levelId}`, {
      name: 'Bee',
    });
    expect(renamed.body.data?.levels).toEqual([
      expect.anything(),
      expect.objectContaining({ name: 'Bee' }),
    ]);
    const removed = await call('DELETE', `/api/admin/dimensions/${id}/levels/${levelId}`);
    expect(removed.body.data?.levels).toHaveLength(1);
  });

  it('reorders levels with POST …/levels:reorder', async () => {
    const created = await call('POST', '/api/admin/dimensions', {
      code: code('LRO'),
      name: 'Lro',
      levels: ['A', 'B'],
    });
    const id = created.body.data?.id as string;
    const [a, b] = (created.body.data?.levels as Array<{ id: string }>).map((level) => level.id);
    const reordered = await call('POST', `/api/admin/dimensions/${id}/levels:reorder`, {
      levelIds: [b, a],
    });
    expect(reordered.status).toBe(200);
    expect(reordered.body.data?.levels).toEqual([
      expect.objectContaining({ id: b, depth: 0 }),
      expect.objectContaining({ id: a, depth: 1 }),
    ]);
    const duplicated = await call('POST', `/api/admin/dimensions/${id}/levels:reorder`, {
      levelIds: [a, a],
    });
    expect(duplicated.status).toBe(400);
  });

  it('manages members: POST, PATCH, :reorder and DELETE', async () => {
    const dimension = await call('POST', '/api/admin/dimensions', {
      code: code('MEM'),
      name: 'Mem',
      levels: ['Top'],
    });
    const id = dimension.body.data?.id as string;
    const a = await call('POST', `/api/admin/dimensions/${id}/members`, {
      code: code('a'),
      name: 'A',
      attributes: { k: 'v' },
    });
    const b = await call('POST', `/api/admin/dimensions/${id}/members`, {
      code: code('b'),
      name: 'B',
    });
    expect(a.status).toBe(201);
    const aId = a.body.data?.id as string;
    const bId = b.body.data?.id as string;
    const patched = await call('PATCH', `/api/admin/dimensions/${id}/members/${aId}`, {
      name: 'Alpha',
    });
    expect(patched.body.data).toMatchObject({ name: 'Alpha', attributes: { k: 'v' } });
    const rootId = await one(
      pool,
      'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL',
      [id],
    );
    const reordered = await call('POST', `/api/admin/dimensions/${id}/members:reorder`, {
      parentId: rootId,
      memberIds: [bId, aId],
    });
    expect(reordered.status).toBe(200);
    expect(reordered.body.data).toEqual({ memberIds: [bId, aId] });
    const deleted = await call('DELETE', `/api/admin/dimensions/${id}/members/${aId}`);
    expect(deleted.body.data).toEqual({ deletedMembers: 1, deletedIntersections: 0 });
  });

  it('DELETE …/members/:id?cascade=true deletes a subtree, and needs the flag for a member with children', async () => {
    const { productId, categoryIds } = await buildFixture(pool, code('M_'));
    const withoutFlag = await call(
      'DELETE',
      `/api/admin/dimensions/${productId}/members/${categoryIds[1]}`,
    );
    expect(withoutFlag.status).toBe(409);
    expect(withoutFlag.body.error?.details?.blocking?.[0]).toMatchObject({ kind: 'children' });
    const cascade = await call(
      'DELETE',
      `/api/admin/dimensions/${productId}/members/${categoryIds[1]}?cascade=true`,
    );
    expect(cascade.body.data).toEqual({ deletedMembers: 2, deletedIntersections: 2 });
  });

  it('PUT /api/admin/time-configuration extends the horizon', async () => {
    const response = await call('PUT', '/api/admin/time-configuration', {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2025,
      horizonEndYear: 2027,
      closedThrough: '2025-06-30',
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ addedMembers: expect.any(Number) });
    expect((response.body.data as { addedMembers: number }).addedMembers).toBeGreaterThan(50);
  });

  it('manages cubes and generates intersections with POST …/intersections:generate', async () => {
    const { productId, locationId, productLeaves, locationLeaves } = await buildFixture(
      pool,
      code('C_'),
    );
    const cube = await call('POST', '/api/admin/cubes', {
      code: code('CUBE'),
      name: code('Cube'),
      dimensionIds: [productId, locationId],
    });
    expect(cube.status).toBe(201);
    const cubeId = cube.body.data?.id as string;
    const generated = await call('POST', `/api/admin/cubes/${cubeId}/intersections:generate`, {
      selections: [productLeaves, locationLeaves],
    });
    expect(generated.status).toBe(200);
    expect(generated.body.data).toEqual({ combinations: 6, created: 6, alreadyExisting: 0 });
    const renamed = await call('PATCH', `/api/admin/cubes/${cubeId}`, { name: code('Renamed') });
    expect(renamed.status).toBe(200);
    const deleted = await call('DELETE', `/api/admin/cubes/${cubeId}`);
    expect(deleted.status).toBe(200);
  });

  it('manages measures: POST, PATCH and DELETE', async () => {
    const created = await call('POST', '/api/admin/measures', {
      code: code('MEAS'),
      name: 'Measure',
      cubeId: fixture.cubeId,
      aggregation: { default: 'average' },
      numberFormat: UNITS_FORMAT,
    });
    expect(created.status).toBe(201);
    const id = created.body.data?.id as string;
    const patched = await call('PATCH', `/api/admin/measures/${id}`, { editable: true });
    expect(patched.body.data).toMatchObject({ editable: true });
    expect((await call('DELETE', `/api/admin/measures/${id}`)).status).toBe(200);
  });

  it('manages worksheets: POST, PATCH and DELETE', async () => {
    const created = await call('POST', '/api/admin/worksheets', {
      name: code('Sheet'),
      rowDimensionIds: [fixture.productId],
      measureIds: [fixture.unitsId],
      horizon: { startPeriodId: fixture.weekIds[0], endPeriodId: fixture.weekIds[5] },
      defaultView: { rowDepths: { [fixture.productId]: 1 }, timeDepth: 2 },
    });
    expect(created.status).toBe(201);
    const id = created.body.data?.id as string;
    const patched = await call('PATCH', `/api/admin/worksheets/${id}`, {
      slicerDimensionIds: [fixture.locationId],
    });
    expect(patched.body.data).toMatchObject({ slicerDimensionIds: [fixture.locationId] });
    expect((await call('DELETE', `/api/admin/worksheets/${id}`)).status).toBe(200);
  });

  it('manages scenarios: POST, PATCH and POST …/:id:copy', async () => {
    const created = await call('POST', '/api/admin/scenarios', {
      code: code('SC'),
      name: code('Scenario'),
    });
    expect(created.status).toBe(201);
    const id = created.body.data?.id as string;
    const patched = await call('PATCH', `/api/admin/scenarios/${id}`, { status: 'archived' });
    expect(patched.body.data).toMatchObject({ status: 'archived' });
    const copied = await call('POST', `/api/admin/scenarios/${fixture.scenarioId}:copy`, {
      code: code('CP'),
      name: code('Copy'),
    });
    expect(copied.status).toBe(201);
    expect(copied.body.data).toMatchObject({
      copiedValues: expect.any(Number),
      scenario: { isDefault: false },
    });
  });

  describe('errors', () => {
    it('answers 409 model_constraint with the blocking data in details', async () => {
      const response = await call('DELETE', `/api/admin/dimensions/${fixture.locationId}`);
      expect(response.status).toBe(409);
      expect(ErrorEnvelopeSchema.safeParse(response.body).success).toBe(true);
      expect(response.body.error?.code).toBe('model_constraint');
      expect(response.body.error?.details?.blocking?.[0]).toMatchObject({
        kind: 'cube',
        id: fixture.cubeId,
      });
    });

    it('answers 400 validation_error with a path for each problem', async () => {
      const response = await call('POST', '/api/admin/dimensions', {
        code: '',
        name: 'x',
        levels: [],
        extra: 1,
      });
      expect(response.status).toBe(400);
      expect(response.body.error?.code).toBe('validation_error');
      expect(response.body.error?.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'code' }),
          expect.objectContaining({ path: 'levels' }),
        ]),
      );
    });

    it('answers 400 for a malformed id and an empty patch', async () => {
      expect((await call('PATCH', '/api/admin/dimensions/abc', { name: 'x' })).status).toBe(400);
      expect((await call('PATCH', `/api/admin/dimensions/${fixture.productId}`, {})).status).toBe(
        400,
      );
    });

    it('answers 400 for a body that is not JSON', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/admin/dimensions',
        headers: { 'content-type': 'application/json' },
        payload: '{not json',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<Body>().error?.code).toBe('bad_request');
    });

    it('answers 404 not_found and 409 duplicate', async () => {
      expect((await call('DELETE', '/api/admin/measures/987654')).body.error?.code).toBe(
        'not_found',
      );
      const duplicate = await call('POST', '/api/admin/scenarios', {
        code: 'R_BASE',
        name: 'Another',
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.error?.code).toBe('duplicate');
    });

    it('answers 422 model_invalid for a measure that breaks a cube rule', async () => {
      const response = await call('POST', '/api/admin/measures', {
        code: code('BAD'),
        name: 'Bad',
        cubeId: fixture.cubeId,
        aggregation: { default: 'weightedAverage' },
        numberFormat: UNITS_FORMAT,
      });
      expect(response.status).toBe(422);
      expect(response.body.error?.code).toBe('model_invalid');
    });

    it('does not leak internal errors', async () => {
      const broken = Fastify();
      await broken.register(adminModelRoutes, {
        service: {
          createScenario: () => Promise.reject(new Error('secret connection string')),
        } as never,
        getActor: () => 'x',
      });
      const response = await broken.inject({
        method: 'POST',
        url: '/api/admin/scenarios',
        payload: { code: 'a', name: 'b' },
      });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('secret');
      expect(response.json<Body>().error?.code).toBe('internal_error');
      await broken.close();
    });
  });

  it('runs the preHandler before every admin route, so admin authorization can plug in', async () => {
    const guarded = Fastify();
    await guarded.register(adminModelRoutes, {
      service: service(pool),
      getActor: () => 'x',
      preHandler: async (_request, reply) => {
        await reply.code(403).send({ error: { code: 'forbidden', message: 'admins only' } });
      },
    });
    const response = await guarded.inject({
      method: 'POST',
      url: '/api/admin/scenarios',
      payload: { code: code('NO'), name: code('No') },
    });
    expect(response.statusCode).toBe(403);
    expect(
      Number(await one(pool, `SELECT count(*)::text AS v FROM scenario WHERE code LIKE 'NO%'`)),
    ).toBe(0);
    await guarded.close();
  });
});
