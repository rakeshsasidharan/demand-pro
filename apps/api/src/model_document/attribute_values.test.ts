import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attributeAdminRoutes } from './attribute_admin_routes';
import { attributeHarness, type AttributeHarness } from './attribute_test_support';
import type { DocumentAttribute, StandardAttributeDimension } from './attribute_document';
import { mainItemsPayload } from './attribute_members_payload';
import { exportAttributeValues, importAttributeValues } from './values_import';

interface Body {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test responses are checked field by field
  data?: Record<string, any>;
  modelVersion?: number;
  error?: { code: string; message: string; details?: { blocking?: Record<string, unknown>[] } };
}

/** The value list routes of #226 (tech spec §4.5, §8.1) on the converted demo model. */
describe('attribute value list routes', () => {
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
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
  ): Promise<{ status: number; body: Body }> {
    const response = await app.inject({
      method,
      url,
      headers: { 'x-test-user': 'ada@example.test' },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return {
      status: response.statusCode,
      body: response.body === '' ? {} : response.json<Body>(),
    };
  }

  const product = (): StandardAttributeDimension =>
    h.document.dimensions.find(
      (d) => d.kind === 'standard' && d.code === 'PRODUCT',
    ) as StandardAttributeDimension;
  const attribute = (): DocumentAttribute => product().attributes[0]!;
  const base = (): string => `/api/admin/dimensions/${product().id}/attributes/${attribute().id}`;

  /** The attribute's list as `GET members` serves it, which is what the page reads. */
  async function listed(): Promise<{ id: string; code: string; description: string }[]> {
    const members = await call('GET', `/api/dimensions/${product().id}/members`);
    const payload = members.body as unknown as {
      attributes: {
        id: string;
        values: { ids: string[]; codes: string[]; descriptions: string[] };
      }[];
    };
    const { values } = payload.attributes.find((a) => a.id === attribute().id)!;
    return values.ids.map((id, at) => ({
      id,
      code: values.codes[at]!,
      description: values.descriptions[at]!,
    }));
  }

  /** A value no main item uses: a new one. */
  async function addValue(code: string, description?: string): Promise<string> {
    const created = await call('POST', `${base()}/values`, {
      code,
      ...(description === undefined ? {} : { description }),
    });
    expect(created.status).toBe(201);
    return created.body.data!['id'] as string;
  }

  it('adds a value at the end of the list, described by its code unless one is given', async () => {
    const before = (await listed()).length;
    const plain = await call('POST', `${base()}/values`, { code: 'NEW-A' });
    expect(plain.status).toBe(201);
    expect(plain.body.data).toMatchObject({ code: 'NEW-A', description: 'NEW-A' });
    expect(plain.body.modelVersion).toBe(2);
    const described = await call('POST', `${base()}/values`, {
      code: 'NEW-B',
      description: 'Brand new',
    });
    expect(described.body.data).toMatchObject({ code: 'NEW-B', description: 'Brand new' });
    expect(described.body.data!['sortOrder']).toBeGreaterThan(plain.body.data!['sortOrder']);
    const list = await listed();
    expect(list).toHaveLength(before + 2);
    expect(list.at(-1)).toMatchObject({ code: 'NEW-B', description: 'Brand new' });
  });

  it('refuses a duplicate code, the blank code, an empty code and unknown fields', async () => {
    await addValue('DUP');
    const duplicate = await call('POST', `${base()}/values`, { code: 'DUP' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.code).toBe('duplicate');
    const blank = await call('POST', `${base()}/values`, { code: '-' });
    expect(blank.status).toBe(422);
    expect(blank.body.error?.message).toContain('stands for blank');
    expect((await call('POST', `${base()}/values`, { code: '  ' })).status).toBe(400);
    expect((await call('POST', `${base()}/values`, { code: 'X', extra: 1 })).status).toBe(400);
    expect((await call('POST', `${base()}/values`, { code: 'X'.repeat(101) })).status).toBe(400);
  });

  it('answers 404 for an unknown dimension, attribute or value', async () => {
    expect(
      (await call('POST', `/api/admin/dimensions/999/attributes/1/values`, { code: 'A' })).status,
    ).toBe(404);
    expect(
      (
        await call('POST', `/api/admin/dimensions/${product().id}/attributes/999/values`, {
          code: 'A',
        })
      ).status,
    ).toBe(404);
    expect((await call('PATCH', `${base()}/values/999`, { description: 'x' })).status).toBe(404);
    expect((await call('DELETE', `${base()}/values/999`)).status).toBe(404);
  });

  it('edits a description and leaves the code, other values and the version of a no-op alone', async () => {
    const id = await addValue('EDIT-ME', 'Before');
    const edited = await call('PATCH', `${base()}/values/${id}`, { description: 'After' });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({ id, code: 'EDIT-ME', description: 'After' });
    const same = await call('PATCH', `${base()}/values/${id}`, { description: 'After' });
    expect(same.body.modelVersion).toBe(edited.body.modelVersion);
    expect((await listed()).find((value) => value.id === id)).toMatchObject({
      code: 'EDIT-ME',
      description: 'After',
    });
  });

  it('fixes the code: the body takes a description only', async () => {
    const id = await addValue('FIXED');
    const renamed = await call('PATCH', `${base()}/values/${id}`, { code: 'CHANGED' });
    expect(renamed.status).toBe(400);
    expect((await call('PATCH', `${base()}/values/${id}`, {})).status).toBe(400);
    expect((await call('PATCH', `${base()}/values/${id}`, { description: '' })).status).toBe(400);
    expect((await listed()).find((value) => value.id === id)?.code).toBe('FIXED');
  });

  it('keeps the blank value - as it is', async () => {
    const blank = attribute().values.ids[attribute().values.codes.indexOf('-')]!;
    const edit = await call('PATCH', `${base()}/values/${blank}`, { description: 'None' });
    expect(edit.status).toBe(422);
    const remove = await call('DELETE', `${base()}/values/${blank}`);
    expect(remove.status).toBe(422);
    expect((await listed()).find((value) => value.id === blank)?.code).toBe('-');
  });

  it('deletes a value no main item uses and keeps every main item on its value', async () => {
    const dimension = product();
    const column = dimension.mainItems.valueIndex[attribute().id] as Int32Array;
    const codesBefore = Array.from(column, (at) => attribute().values.codes[at]);
    // A value that was just added is used by no main item.
    const unused = await addValue('UNUSED');
    const deleted = await call('DELETE', `${base()}/values/${unused}`);
    expect(deleted.status).toBe(200);
    expect((await listed()).some((value) => value.id === unused)).toBe(false);
    const current = (await h.service.current()).document.dimensions.find(
      (d) => d.id === dimension.id,
    ) as StandardAttributeDimension;
    const after = current.attributes.find((a) => a.id === attribute().id)!;
    const columnAfter = current.mainItems.valueIndex[attribute().id] as Int32Array;
    expect(Array.from(columnAfter, (at) => after.values.codes[at])).toEqual(codesBefore);
  });

  it('moves the positions after a deleted value so main items keep their values', async () => {
    const dimension = product();
    const list = attribute();
    // Free the first value from its main items (they move to -), then delete it from the middle.
    const target = list.values.ids.findIndex((_, at) => list.values.codes[at] !== '-');
    const items = dimension.mainItems.valueIndex[list.id]!;
    const blank = list.values.ids[list.values.codes.indexOf('-')]!;
    const users = dimension.mainItems.ids.filter((_, row) => items[row] === target);
    for (const item of users) {
      const moved = await call('PATCH', `/api/admin/dimensions/${dimension.id}/members/${item}`, {
        values: { [list.id]: blank },
      });
      expect(moved.status).toBe(200);
    }
    const before = (await h.service.current()).document.dimensions.find(
      (d) => d.id === dimension.id,
    ) as StandardAttributeDimension;
    const beforeList = before.attributes.find((a) => a.id === list.id)!;
    const beforeColumn = before.mainItems.valueIndex[list.id] as Int32Array;
    const namesBefore = Array.from(beforeColumn, (at) => beforeList.values.codes[at]);
    const removed = await call('DELETE', `${base()}/values/${list.values.ids[target]!}`);
    expect(removed.status).toBe(200);
    const after = (await h.service.current()).document.dimensions.find(
      (d) => d.id === dimension.id,
    ) as StandardAttributeDimension;
    const afterList = after.attributes.find((a) => a.id === list.id)!;
    const afterColumn = after.mainItems.valueIndex[list.id] as Int32Array;
    expect(afterList.values.ids).toHaveLength(beforeList.values.ids.length - 1);
    expect(Array.from(afterColumn, (at) => afterList.values.codes[at])).toEqual(namesBefore);
  });

  it('refuses to delete a value a main item uses, naming the items (D16)', async () => {
    const dimension = product();
    const list = attribute();
    const items = dimension.mainItems.valueIndex[list.id]!;
    const position = items[0]!;
    const code = list.values.codes[position]!;
    const users = Array.from(items).filter((at) => at === position).length;
    const blocked = await call('DELETE', `${base()}/values/${list.values.ids[position]!}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.code).toBe('model_constraint');
    const blocking = blocked.body.error!.details!.blocking!;
    expect(blocking[0]).toMatchObject({ kind: 'attribute_value', code, count: users });
    expect(blocking.slice(1).every((entry) => entry['kind'] === 'main_item')).toBe(true);
    expect(blocking.slice(1).map((entry) => entry['code'])).toContain(dimension.mainItems.codes[0]);
    expect(blocking.length).toBe(1 + Math.min(users, 20));
    expect((await listed()).some((value) => value.code === code)).toBe(true);
  });

  it('shows a new value to the members payload at once, ready to pick for a main item', async () => {
    const id = await addValue('PICK-ME', 'Pick me');
    const dimension = product();
    const item = dimension.mainItems.ids[0]!;
    const picked = await call('PATCH', `/api/admin/dimensions/${dimension.id}/members/${item}`, {
      values: { [attribute().id]: id },
    });
    expect(picked.status).toBe(200);
    expect(picked.body.data!['values'][attribute().id]).toBe(id);
    // The value is now in use.
    expect((await call('DELETE', `${base()}/values/${id}`)).status).toBe(409);
  });

  it('records each change under the signed-in user', async () => {
    const id = await addValue('AUDIT');
    await call('PATCH', `${base()}/values/${id}`, { description: 'Audited' });
    const head = (await h.log.modelHead()) as unknown as {
      change?: { user: string; entity: string; action: string };
    };
    expect(head.change).toMatchObject({
      user: 'ada@example.test',
      entity: 'attribute_value',
      action: 'update',
    });
  });

  it('imports a value file: adds codes, updates descriptions, keeps what the file leaves out', async () => {
    const existing = attribute().values.codes.find((code) => code !== '-')!;
    const csv = [
      'code,description',
      `${existing},Renamed by file`,
      'FILE-1,First',
      'FILE-2,',
      '',
    ].join('\n');
    const response = await call('POST', `${base()}/values:import`, { csv, fileName: 'v.csv' });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      type: 'attribute_values',
      ok: true,
      stats: { valuesCreated: 2, valuesUpdated: 1, rows: 3 },
    });
    const list = await listed();
    expect(list.find((value) => value.code === existing)?.description).toBe('Renamed by file');
    expect(list.find((value) => value.code === 'FILE-1')?.description).toBe('First');
    expect(list.find((value) => value.code === 'FILE-2')?.description).toBe('FILE-2');
    expect(list.length).toBe(attribute().values.ids.length + 2);
    const again = await call('POST', `${base()}/values:import`, { csv });
    expect(again.body.modelVersion).toBe(response.body.modelVersion);
  });

  it('imports nothing when the file has a problem, and reports each with its row', async () => {
    const before = (await listed()).length;
    const csv = [
      'code,description',
      'GOOD,Fine',
      ',No code',
      '-,Blank',
      'GOOD,Again',
      'a,b,c',
    ].join('\n');
    const response = await call('POST', `${base()}/values:import`, { csv, fileName: 'bad.csv' });
    expect(response.status).toBe(200);
    const report = response.body.data!;
    expect(report['ok']).toBe(false);
    expect(report['issues']).toEqual([
      { file: 'bad.csv', row: 3, column: 'code', reason: 'the code is empty' },
      expect.objectContaining({ row: 4, column: 'code' }),
      expect.objectContaining({ row: 5, column: 'code' }),
      expect.objectContaining({ row: 6 }),
    ]);
    expect(await listed()).toHaveLength(before);
    expect(response.body.modelVersion).toBe(1);
  });

  it('refuses a file with the wrong header or no content', async () => {
    const wrong = await call('POST', `${base()}/values:import`, { csv: 'id,label\nA,B' });
    expect(wrong.body.data!['ok']).toBe(false);
    expect(wrong.body.data!['issues'][0].reason).toContain('code,description');
    const empty = await call('POST', `${base()}/values:import`, { csv: '' });
    expect(empty.body.data!['ok']).toBe(false);
    expect((await call('POST', `${base()}/values:import`, {})).status).toBe(400);
    const codeOnly = await call('POST', `${base()}/values:import`, {
      csv: 'code\nCODE-ONLY',
    });
    expect(codeOnly.body.data!['ok']).toBe(true);
    expect((await listed()).find((value) => value.code === 'CODE-ONLY')?.description).toBe(
      'CODE-ONLY',
    );
  });

  it('exports the list as a file that imports back to the same list', async () => {
    await addValue('WITH,COMMA', 'Has "quotes", and a comma');
    const dimension = product();
    const { document } = await h.service.current();
    const csv = exportAttributeValues(document, dimension.id, attribute().id);
    expect(csv.split('\n')[0]).toBe('code,description');
    expect(csv).not.toMatch(/^-,/m);
    const result = importAttributeValues(document, dimension.id, attribute().id, csv);
    expect(result.report).toMatchObject({
      ok: true,
      stats: { valuesCreated: 0, valuesUpdated: 0 },
    });
    expect(result.document).toBe(document);
  });

  it('serves the same lists in the members payload as the document holds', async () => {
    const { document } = await h.service.current();
    const dimension = document.dimensions.find(
      (d) => d.id === product().id,
    ) as StandardAttributeDimension;
    const payload = mainItemsPayload(dimension);
    expect(payload.attributes.find((a) => a.id === attribute().id)?.values.codes).toEqual(
      attribute().values.codes,
    );
  });
});
