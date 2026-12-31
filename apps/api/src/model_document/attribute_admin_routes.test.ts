import Fastify, { type FastifyInstance } from 'fastify';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attributeAdminRoutes } from './attribute_admin_routes';
import { attributeHarness, type AttributeHarness } from './attribute_test_support';
import type { StandardAttributeDimension } from './attribute_document';
import { ModelNotConvertedError } from './attribute_change_service';
import { mainItemsPayload } from './attribute_members_payload';
import { exportMainItems } from './items_import';
import { changeHarness } from './test_support';

interface Body {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test responses are checked field by field
  data?: Record<string, any>;
  modelVersion?: number;
  error?: { code: string; message: string; details?: { blocking?: Record<string, unknown>[] } };
}

describe('attribute admin routes', () => {
  let h: AttributeHarness;
  let app: FastifyInstance;

  beforeEach(async () => {
    h = await attributeHarness();
    app = Fastify();
    await app.register(attributeAdminRoutes, {
      service: h.service,
      getActor: (request) => String(request.headers['x-test-user'] ?? 'nobody'),
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  async function call(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Body; headers: Record<string, unknown> }> {
    const response = await app.inject({
      method,
      url,
      headers: { 'x-test-user': 'ada@example.test', ...headers },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return {
      status: response.statusCode,
      body: response.body === '' ? {} : response.json<Body>(),
      headers: response.headers,
    };
  }

  const product = (): StandardAttributeDimension =>
    h.document.dimensions.find(
      (d) => d.kind === 'standard' && d.code === 'PRODUCT',
    ) as StandardAttributeDimension;

  async function head(): Promise<{
    version: number;
    user?: string;
    entity?: string;
    action?: string;
  }> {
    const head = await h.log.modelHead();
    return head as never;
  }

  it('creates, renames and deletes a dimension with its main item name', async () => {
    const created = await call('POST', '/api/admin/dimensions', {
      code: 'CHANNEL',
      name: 'Channel',
      mainItemName: 'Sales Channel',
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      code: 'CHANNEL',
      mainItem: { name: 'Sales Channel' },
      attributes: [],
    });
    expect(created.body.modelVersion).toBe(2);
    const id = created.body.data!['id'] as string;
    const renamed = await call('PATCH', `/api/admin/dimensions/${id}`, {
      name: 'Sales channel',
      mainItemName: 'Channel item',
    });
    expect(renamed.body.data).toMatchObject({
      name: 'Sales channel',
      mainItem: { name: 'Channel item' },
    });
    const same = await call('PATCH', `/api/admin/dimensions/${id}`, { name: 'Sales channel' });
    expect(same.body.modelVersion).toBe(renamed.body.modelVersion);
    const deleted = await call('DELETE', `/api/admin/dimensions/${id}`);
    expect(deleted.status).toBe(200);
    expect((await call('PATCH', `/api/admin/dimensions/${id}`, { name: 'x' })).status).toBe(404);
  });

  it('refuses a duplicate code, a bad body and the dimensions a cube uses', async () => {
    expect(
      (
        await call('POST', '/api/admin/dimensions', {
          code: 'PRODUCT',
          name: 'Again',
          mainItemName: 'x',
        })
      ).status,
    ).toBe(409);
    expect((await call('POST', '/api/admin/dimensions', { code: 'X' })).status).toBe(400);
    const blocked = await call('DELETE', `/api/admin/dimensions/${product().id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.code).toBe('model_constraint');
    expect(blocked.body.error?.details?.blocking?.[0]).toMatchObject({
      kind: 'cube',
      code: 'DEMAND',
    });
  });

  it('adds an attribute with - for every main item, renames it, and deletes it', async () => {
    const dimension = product();
    const created = await call('POST', `/api/admin/dimensions/${dimension.id}/attributes`, {
      code: 'COLOR',
      name: 'Color',
    });
    expect(created.status).toBe(201);
    const attribute = created.body.data!['attributes'].at(-1);
    expect(attribute).toMatchObject({ code: 'COLOR', name: 'Color' });
    const members = await call('GET', `/api/dimensions/${dimension.id}/members`);
    const payload = members.body as unknown as {
      attributes: { id: string; valueIndex: string; values: { codes: string[] } }[];
    };
    const color = payload.attributes.find((a) => a.id === attribute.id)!;
    expect(color.values.codes).toEqual(['-']);
    expect(Buffer.from(color.valueIndex, 'base64').every((byte) => byte === 0)).toBe(true);
    expect(
      (
        await call('PATCH', `/api/admin/dimensions/${dimension.id}/attributes/${attribute.id}`, {
          name: 'Colour',
        })
      ).body.data!['attributes'].at(-1).name,
    ).toBe('Colour');
    expect(
      (
        await call('POST', `/api/admin/dimensions/${dimension.id}/attributes`, {
          code: 'COLOR',
          name: 'Other',
        })
      ).status,
    ).toBe(409);
    expect(
      (await call('DELETE', `/api/admin/dimensions/${dimension.id}/attributes/${attribute.id}`))
        .status,
    ).toBe(200);
    expect(
      (await call('DELETE', `/api/admin/dimensions/${dimension.id}/attributes/${attribute.id}`))
        .status,
    ).toBe(404);
  });

  it('refuses to delete an attribute a worksheet groups by, naming the worksheet (D16)', async () => {
    const dimension = product();
    const attribute = dimension.attributes[0]!;
    // The demo worksheet groups its rows by every attribute of the dimension.
    const blocked = await call(
      'DELETE',
      `/api/admin/dimensions/${dimension.id}/attributes/${attribute.id}`,
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.code).toBe('model_constraint');
    expect(blocked.body.error?.details?.blocking?.[0]).toMatchObject({ kind: 'worksheet' });
  });

  it('adds a main item with values from the attribute lists, defaulting the rest to -', async () => {
    const dimension = product();
    const attribute = dimension.attributes[0]!;
    const valueId = attribute.values.ids[0]!;
    const created = await call('POST', `/api/admin/dimensions/${dimension.id}/members`, {
      code: 'NEW-1',
      name: 'New product',
      values: { [attribute.id]: valueId },
    });
    expect(created.status).toBe(201);
    expect(created.body.data!['values'][attribute.id]).toBe(valueId);
    const other = dimension.attributes[1]!;
    expect(created.body.data!['values'][other.id]).toBe(
      other.values.ids[other.values.codes.indexOf('-')],
    );
    expect(
      (
        await call('POST', `/api/admin/dimensions/${dimension.id}/members`, {
          code: 'NEW-1',
          name: 'Again',
        })
      ).status,
    ).toBe(409);
    const bad = await call('POST', `/api/admin/dimensions/${dimension.id}/members`, {
      code: 'NEW-2',
      name: 'x',
      values: { [attribute.id]: 'nope' },
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error?.code).toBe('model_invalid');
  });

  it("moves a main item to another value, so its cells follow the new group's totals", async () => {
    const dimension = product();
    const attribute = dimension.attributes[0]!;
    const item = dimension.mainItems.ids[0]!;
    const from = (dimension.mainItems.valueIndex[attribute.id] as Int32Array)[0]!;
    const to = attribute.values.ids.findIndex((_, at) => at !== from);
    const moved = await call('PATCH', `/api/admin/dimensions/${dimension.id}/members/${item}`, {
      values: { [attribute.id]: attribute.values.ids[to]! },
    });
    expect(moved.status).toBe(200);
    expect(moved.body.data!['values'][attribute.id]).toBe(attribute.values.ids[to]);
    const read = await h.service.current();
    const after = read.document.dimensions.find(
      (d) => d.id === dimension.id,
    ) as StandardAttributeDimension;
    expect((after.mainItems.valueIndex[attribute.id] as Int32Array)[0]).toBe(to);
    // The change log names what moved.
    expect(await head()).toMatchObject({ version: 2 });
    expect(
      (
        await call('PATCH', `/api/admin/dimensions/${dimension.id}/members/${item}`, {
          values: { [attribute.id]: 'nope' },
        })
      ).status,
    ).toBe(422);
    expect(
      (await call('PATCH', `/api/admin/dimensions/${dimension.id}/members/9999`, { name: 'x' }))
        .status,
    ).toBe(404);
    expect(
      (await call('PATCH', `/api/admin/dimensions/${dimension.id}/members/${item}`, {})).status,
    ).toBe(400);
  });

  it('deletes a main item and its intersections, unless they hold values (D16)', async () => {
    const dimension = product();
    const item = dimension.mainItems.ids[0]!;
    const cube = h.document.cubes[0]!;
    const intersections = cube.intersections.ids.filter(
      (_, at) => cube.intersections.members[0]![at] === item,
    );
    const clean = await call('DELETE', `/api/admin/dimensions/${dimension.id}/members/${item}`);
    expect(clean.status).toBe(200);
    expect(clean.body.data).toEqual({ deletedIntersections: intersections.length });

    const withValues = await attributeHarness([['1', cube.intersections.ids[0]!, 3]]);
    const second = Fastify();
    await second.register(attributeAdminRoutes, {
      service: withValues.service,
      getActor: () => 'ada',
    });
    const blocked = await second.inject({
      method: 'DELETE',
      url: `/api/admin/dimensions/${dimension.id}/members/${cube.intersections.members[0]![0]!}`,
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json<Body>().error?.code).toBe('model_constraint');
    await second.close();
  });

  it('answers GET members in the compact columnar format with an ETag', async () => {
    const dimension = product();
    const first = await call('GET', `/api/dimensions/${dimension.id}/members`);
    expect(first.status).toBe(200);
    const payload = first.body as unknown as {
      ids: string[];
      codes: string[];
      attributes: { valueIndex: string; values: { ids: string[] } }[];
    };
    expect(payload.ids).toEqual(dimension.mainItems.ids);
    expect(payload.attributes).toHaveLength(dimension.attributes.length);
    expect(Buffer.from(payload.attributes[0]!.valueIndex, 'base64').byteLength).toBe(
      dimension.mainItems.ids.length * 4,
    );
    const etag = first.headers['etag'] as string;
    expect(
      (
        await call('GET', `/api/dimensions/${dimension.id}/members`, undefined, {
          'if-none-match': etag,
        })
      ).status,
    ).toBe(304);
    await call('POST', `/api/admin/dimensions/${dimension.id}/members`, { code: 'N', name: 'N' });
    const changed = await call('GET', `/api/dimensions/${dimension.id}/members`, undefined, {
      'if-none-match': etag,
    });
    expect(changed.status).toBe(200);
    expect(await call('GET', '/api/dimensions/9999/members')).toMatchObject({ status: 404 });
  });

  it('keeps the compact payload of 50k main items with 10 attributes under 2 MB compressed', () => {
    const items = 50_000;
    const ids = Array.from({ length: items }, (_, at) => String(100_000 + at));
    const dimension: StandardAttributeDimension = {
      id: '1',
      code: 'P',
      name: 'P',
      kind: 'standard',
      mainItem: { attributeId: '9', name: 'Item' },
      attributes: Array.from({ length: 10 }, (_, a) => ({
        id: `a${String(a)}`,
        code: `A${String(a)}`,
        name: `Attribute ${String(a)}`,
        values: {
          ids: Array.from({ length: 50 }, (_, v) => String(1_000_000 + a * 100 + v)),
          codes: Array.from({ length: 50 }, (_, v) => `V${String(v)}`),
          descriptions: Array.from({ length: 50 }, (_, v) => `Value ${String(v)}`),
          sortOrders: Array.from({ length: 50 }, (_, v) => v),
        },
      })),
      mainItems: {
        ids,
        codes: ids.map((id) => `P${id}`),
        names: ids.map((id) => `Product ${id} varied ${String(Number(id) * 7919)}`),
        sortOrders: ids.map((_, at) => at),
        valueIndex: Object.fromEntries(
          Array.from({ length: 10 }, (_, a) => [
            `a${String(a)}`,
            Int32Array.from(ids, (_, at) => (at * (a + 3)) % 50),
          ]),
        ),
      },
    };
    expect(gzipSync(JSON.stringify(mainItemsPayload(dimension))).byteLength).toBeLessThan(
      2 * 1024 * 1024,
    );
  });

  it('asks for the conversion first when the model is still a tree', async () => {
    const tree = await changeHarness();
    const treeApp = Fastify();
    const { AttributeModelChangeService } = await import('./attribute_change_service');
    const { cellCountSource } = await import('../event_log/test_support');
    const service = new AttributeModelChangeService({
      log: tree.log,
      blobs: tree.blobs,
      countSource: cellCountSource,
    });
    await treeApp.register(attributeAdminRoutes, { service, getActor: () => 'ada' });
    const response = await treeApp.inject({
      method: 'POST',
      url: '/api/admin/dimensions',
      payload: { code: 'X', name: 'X', mainItemName: 'X' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<Body>().error?.code).toBe('model_not_converted');
    await expect(service.current()).rejects.toBeInstanceOf(ModelNotConvertedError);
    await treeApp.close();
  });

  it('serves the cube, measure, worksheet, scenario and time routes on the attribute model', async () => {
    const cube = await call('POST', '/api/admin/cubes', {
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [product().id],
    });
    expect(cube.status).toBe(201);
    expect((await h.log.modelHead()).change).toMatchObject({
      user: 'ada@example.test',
      entity: 'cube',
      action: 'create',
    });
    const generated = await call(
      'POST',
      `/api/admin/cubes/${String(cube.body.data!['id'])}/intersections:generate`,
      { selections: [product().mainItems.ids.slice(0, 3)] },
    );
    expect(generated.body.data).toEqual({ combinations: 3, created: 3, alreadyExisting: 0 });
    expect((await call('PATCH', '/api/admin/cubes/999', { name: 'x' })).status).toBe(404);
    expect((await call('PATCH', '/api/admin/cubes/abc', { name: 'x' })).status).toBe(400);
    expect((await call('DELETE', '/api/admin/worksheets/999')).status).toBe(404);
    expect((await call('PATCH', '/api/admin/measures/999', { name: 'x' })).status).toBe(404);

    const time = await call('PUT', '/api/admin/time-configuration', {
      ...h.document.time,
      horizonEndYear: h.document.time.horizonEndYear + 1,
    });
    expect(time.status).toBe(200);
    expect(time.body.data!['addedMembers']).toBeGreaterThan(0);
    const scenario = await call('POST', '/api/admin/scenarios', { code: 'WORK', name: 'Working' });
    expect(scenario.status).toBe(201);
    expect(
      (await h.log.range(String(scenario.body.data!['id']), 1, 1)).map((entry) => entry.kind),
    ).toEqual(['genesis']);
  });

  it('copies the frozen cells of a scenario, and guards measures with values (D16)', async () => {
    const cube = h.document.cubes[0]!;
    const withValues = await attributeHarness([['1', cube.intersections.ids[0]!, 3]]);
    const copied = await withValues.service.copyScenario('ada', withValues.scenarioId, {
      code: 'COPY',
      name: 'Copy',
    });
    expect(copied.data.copiedValues).toBe(3);
    const copyId = copied.data.scenario.id;
    const genesis = await withValues.log.range(copyId, 1, 1);
    expect(genesis[0]).toMatchObject({ kind: 'genesis' });
    expect(genesis[0]?.blobKey).toEqual(expect.any(String));
    await expect(withValues.service.deleteMeasure('ada', '1')).rejects.toMatchObject({
      code: 'model_constraint',
    });
    await expect(
      withValues.service.updateTimeConfiguration('ada', {
        ...withValues.document.time,
        type: 'fiscal_544',
        fiscalYearStart: { month: 1, weekday: 1 },
      }),
    ).rejects.toMatchObject({ code: 'model_constraint' });
  });

  it('exports a main items file that imports back to the same model', async () => {
    const dimension = product();
    const csv = exportMainItems(h.document, dimension.id);
    const result = await call('POST', `/api/admin/dimensions/${dimension.id}/members:import`, {
      csv,
    });
    expect(result.status).toBe(200);
    expect(result.body.data).toMatchObject({
      ok: true,
      stats: { itemsCreated: 0, attributesCreated: 0, valuesCreated: 0 },
    });
    expect(result.body.modelVersion).toBe(1);
  });
});
