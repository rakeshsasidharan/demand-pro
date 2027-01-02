import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminModelRoutes } from '../model/admin_routes';
import { changeHarness, dimensionByCode, memberIdByCode, type ChangeHarness } from './test_support';

interface Body {
  data?: Record<string, unknown> & { id?: string; levels?: { id: string; depth: number }[] };
  modelVersion?: number;
  error?: {
    code: string;
    message: string;
    details?: { blocking?: Record<string, unknown>[] };
  };
}

/** The admin routes of tech spec §8.1 driven by the model-document service (#143, #144). */
describe('admin routes over the model document', () => {
  let h: ChangeHarness;
  let app: FastifyInstance;

  beforeEach(async () => {
    h = await changeHarness();
    app = Fastify();
    await app.register(adminModelRoutes, {
      service: h.service,
      getActor: (request) => String(request.headers['x-test-user'] ?? 'nobody'),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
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

  it('POST /api/admin/dimensions creates a dimension (201) and records the user on the head', async () => {
    const { status, body } = await call('POST', '/api/admin/dimensions', {
      code: 'CHANNEL',
      name: 'Channel',
      levels: ['Group', 'Channel'],
    });
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ kind: 'standard', levels: [{ depth: 0 }, { depth: 1 }] });
    expect(body.modelVersion).toBe(2);
    expect((await h.log.modelHead()).change?.user).toBe('ada@example.test');
  });

  it('PATCH and DELETE /api/admin/dimensions/:id', async () => {
    const created = await call('POST', '/api/admin/dimensions', {
      code: 'TEMP',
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
    const gone = await call('PATCH', `/api/admin/dimensions/${id}`, { name: 'Again' });
    expect(gone.status).toBe(404);
    expect(gone.body.error?.code).toBe('not_found');
  });

  it('answers 400 for an invalid body and 409 duplicate for a taken code', async () => {
    const invalid = await call('POST', '/api/admin/dimensions', { code: 'X', levels: [] });
    expect(invalid.status).toBe(400);
    const duplicate = await call('POST', '/api/admin/dimensions', {
      code: 'PRODUCT',
      name: 'Again',
      levels: ['L'],
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.code).toBe('duplicate');
  });

  it('DELETE of a dimension a cube uses answers 409 model_constraint with the blocking data', async () => {
    const product = dimensionByCode(h.document, 'PRODUCT');
    const { status, body } = await call('DELETE', `/api/admin/dimensions/${product.id}`);
    expect(status).toBe(409);
    expect(body.error?.code).toBe('model_constraint');
    expect(body.error?.details?.blocking).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'cube', code: 'DEMAND' })]),
    );
    expect((await h.log.modelHead()).version).toBe(1);
  });

  it('creates (201), updates and deletes members', async () => {
    const product = dimensionByCode(h.document, 'PRODUCT');
    const category = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-0-0');
    const created = await call('POST', `/api/admin/dimensions/${product.id}/members`, {
      code: 'NEW-FAMILY',
      name: 'New family',
      parentId: category,
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ parentId: category, isLeaf: true, sortOrder: 2 });
    const id = created.body.data?.id as string;

    const patched = await call('PATCH', `/api/admin/dimensions/${product.id}/members/${id}`, {
      name: 'Renamed family',
    });
    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({ name: 'Renamed family' });

    const deleted = await call('DELETE', `/api/admin/dimensions/${product.id}/members/${id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toEqual({ deletedMembers: 1, deletedIntersections: 0 });
    expect(deleted.body.modelVersion).toBe(4);
  });

  it('DELETE of a member with children needs cascade=true', async () => {
    const product = dimensionByCode(h.document, 'PRODUCT');
    const family1 = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-1-1');
    const url = `/api/admin/dimensions/${product.id}/members/${family1}`;
    const blocked = await call('DELETE', url);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.details?.blocking?.[0]).toMatchObject({
      kind: 'children',
      count: 2,
    });
    const cascaded = await call('DELETE', `${url}?cascade=true`);
    expect(cascaded.status).toBe(200);
    expect(cascaded.body.data).toEqual({ deletedMembers: 3, deletedIntersections: 8 });
  });

  it('answers 422 for a time member and for the root', async () => {
    const time = dimensionByCode(h.document, 'TIME');
    const timeMember = await call('POST', `/api/admin/dimensions/${time.id}/members`, {
      code: 'X',
      name: 'X',
    });
    expect(timeMember.status).toBe(422);
    const product = dimensionByCode(h.document, 'PRODUCT');
    const root = memberIdByCode(h.document, 'PRODUCT', 'ALL');
    const rootChange = await call('PATCH', `/api/admin/dimensions/${product.id}/members/${root}`, {
      name: 'Everything',
    });
    expect(rootChange.status).toBe(422);
    expect(rootChange.body.error?.code).toBe('model_invalid');
  });

  it('PUT /api/admin/time-configuration extends the horizon', async () => {
    const { status, body } = await call('PUT', '/api/admin/time-configuration', {
      ...h.document.time,
      horizonEndYear: h.document.time.horizonEndYear + 1,
    });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ removedMembers: 0 });
    const shrunk = await call('PUT', '/api/admin/time-configuration', {
      ...h.document.time,
      horizonEndYear: h.document.time.horizonStartYear,
    });
    expect(shrunk.status).toBe(409);
    expect(shrunk.body.error?.code).toBe('model_constraint');
  });

  it('creates (201), generates intersections for, and deletes a cube', async () => {
    const product = dimensionByCode(h.document, 'PRODUCT');
    const created = await call('POST', '/api/admin/cubes', {
      code: 'SUPPLY',
      name: 'Supply',
      dimensionIds: [product.id],
    });
    expect(created.status).toBe(201);
    const id = created.body.data?.id as string;
    const root = memberIdByCode(h.document, 'PRODUCT', 'ALL');
    const generated = await call('POST', `/api/admin/cubes/${id}/intersections:generate`, {
      selections: [[root]],
    });
    expect(generated.status).toBe(200);
    expect(generated.body.data).toEqual({ combinations: 12, created: 12, alreadyExisting: 0 });
    const patched = await call('PATCH', `/api/admin/cubes/${id}`, { name: 'Supply plan' });
    expect(patched.body.data).toMatchObject({ name: 'Supply plan' });
    const deleted = await call('DELETE', `/api/admin/cubes/${id}`);
    expect(deleted.status).toBe(200);
    const blocked = await call('DELETE', `/api/admin/cubes/${h.document.cubes[0]!.id}`);
    expect(blocked.status).toBe(409);
  });

  it('creates (201), updates and deletes a measure, and blocks deleting one in use', async () => {
    const cubeId = h.document.cubes[0]!.id;
    const created = await call('POST', '/api/admin/measures', {
      code: 'RETURNS',
      name: 'Returns',
      cubeId,
      aggregation: { default: 'sum' },
      numberFormat: {
        decimals: 0,
        thousandsSeparator: true,
        negativeStyle: 'minus',
        nullDisplay: '—',
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.data?.id as string;
    const patched = await call('PATCH', `/api/admin/measures/${id}`, { name: 'Customer returns' });
    expect(patched.body.data).toMatchObject({ name: 'Customer returns' });
    expect((await call('DELETE', `/api/admin/measures/${id}`)).status).toBe(200);
    const units = h.document.measures[0]!.id;
    const inUse = await call('DELETE', `/api/admin/measures/${units}`);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error?.message).toBe('Measure UNITS is still in use');
  });

  it('creates (201), updates and deletes a worksheet', async () => {
    const template = h.document.worksheets[0]!;
    const created = await call('POST', '/api/admin/worksheets', {
      name: 'Second plan',
      rowDimensionIds: template.rowDimensionIds,
      measureIds: template.measureIds,
      horizon: template.horizon,
      defaultView: template.defaultView,
    });
    expect(created.status).toBe(201);
    const id = created.body.data?.id as string;
    const invalid = await call('PATCH', `/api/admin/worksheets/${id}`, { measureIds: ['9999'] });
    expect(invalid.status).toBe(422);
    expect((await call('DELETE', `/api/admin/worksheets/${id}`)).status).toBe(200);
  });

  it('creates (201), updates and copies (201) a scenario', async () => {
    const created = await call('POST', '/api/admin/scenarios', { code: 'UPSIDE', name: 'Upside' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ isDefault: false, status: 'active' });
    const id = created.body.data?.id as string;
    const patched = await call('PATCH', `/api/admin/scenarios/${id}`, { isDefault: true });
    expect(patched.body.data).toMatchObject({ isDefault: true });
    const copied = await call('POST', `/api/admin/scenarios/${h.scenarioId}:copy`, {
      code: 'COPY',
      name: 'Copy',
    });
    expect(copied.status).toBe(201);
    expect(copied.body.data).toMatchObject({ copiedValues: 0, scenario: { code: 'COPY' } });
    const archived = await call('PATCH', `/api/admin/scenarios/${id}`, { status: 'archived' });
    expect(archived.status).toBe(409);
  });

  it('deletes a scenario that is neither the default nor the baseline (#223)', async () => {
    const created = await call('POST', '/api/admin/scenarios', { code: 'UPSIDE', name: 'Upside' });
    const id = created.body.data?.id as string;
    const version = created.body.modelVersion as number;
    const deleted = await call('DELETE', `/api/admin/scenarios/${id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.modelVersion).toBe(version + 1);
    const again = await call('DELETE', `/api/admin/scenarios/${id}`);
    expect(again.status).toBe(404);
  });

  it('refuses to delete the default scenario with model_constraint (#223)', async () => {
    const refused = await call('DELETE', `/api/admin/scenarios/${h.scenarioId}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('model_constraint');
    expect(refused.body.error?.details).toMatchObject({
      blocking: [{ kind: 'default_scenario', id: h.scenarioId }],
    });
  });

  it('refuses to delete the baseline scenario when it is not the default (#223)', async () => {
    const created = await call('POST', '/api/admin/scenarios', { code: 'baseline', name: 'Base' });
    const id = created.body.data?.id as string;
    const refused = await call('DELETE', `/api/admin/scenarios/${id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.details).toMatchObject({
      blocking: [{ kind: 'baseline_scenario', id }],
    });
  });
});
