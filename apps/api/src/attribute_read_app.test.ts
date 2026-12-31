import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import {
  AttributeIntersectionsResponseSchema,
  AttributeMembersPayloadSchema,
  AttributeModelResponseSchema,
  AttributeWorksheetResponseSchema,
  AttributeWorksheetsResponseSchema,
  IntersectionsResponseSchema,
  ModelResponseSchema,
  WorksheetResponseSchema,
  WorksheetsResponseSchema,
  decodeIntersections,
} from '@demandpro/domain';
import type { FastifyInstance } from 'fastify';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { registerAuthorization } from './auth/authorization';
import { registerSessionAuth } from './auth/session_auth';
import { memoryStores } from './document_test_support';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
} from './model_document/attribute_document';
import { convertToAttributes } from './model_document/convert_attributes';
import { buildDemoDocument } from './model_document/test_support';

/**
 * #252 through the running API (`buildApp` over the stores, with the session checks): the read
 * endpoints answer the attribute payloads when the head model is in the attribute format, and
 * the tree payloads on a tree head.
 */

const KEYS = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
})();
const ORIGIN = 'https://demandpro.example.dev';
const session = (role: 'planner' | 'admin') => ({
  cookie: `${SESSION_COOKIE}=${signSessionToken(KEYS.privatePem, { email: `${role}@example.test`, role })}`,
  [CSRF_HEADER]: '1',
  origin: ORIGIN,
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(stores: Awaited<ReturnType<typeof memoryStores>>): Promise<FastifyInstance> {
  app = buildApp({}, { stores });
  registerSessionAuth(app, { mode: 'session', publicKeyPem: KEYS.publicPem, appOrigin: ORIGIN });
  registerAuthorization(app);
  await app.ready();
  return app;
}

function get(server: FastifyInstance, url: string, headers: Record<string, string> = {}) {
  return server.inject({ method: 'GET', url, headers: { ...session('planner'), ...headers } });
}

/** The converted demo model as model version 1. */
function convertedDemo(): AttributeModelDocument {
  return { ...convertToAttributes(buildDemoDocument()).document, modelVersion: 1 };
}

function standardDimensions(document: AttributeModelDocument): StandardAttributeDimension[] {
  return document.dimensions.filter(
    (dimension): dimension is StandardAttributeDimension => dimension.kind === 'standard',
  );
}

describe('read endpoints on a model in the attribute format', () => {
  it('GET /model answers the attribute model with an ETag per model version', async () => {
    const document = convertedDemo();
    const server = await start(await memoryStores(document));
    const response = await get(server, '/api/model');
    expect(response.statusCode).toBe(200);
    const body = AttributeModelResponseSchema.parse(response.json());
    expect(body.format).toBe(2);
    expect(body.modelVersion).toBe(1);
    expect(body.dimensions[0]?.kind).toBe('time');
    const product = standardDimensions(document).find((d) => d.code === 'PRODUCT');
    const view = body.dimensions.find((d) => d.code === 'PRODUCT');
    expect(view).toEqual({
      id: product?.id,
      code: 'PRODUCT',
      name: product?.name,
      kind: 'standard',
      mainItem: product?.mainItem,
      attributes: product?.attributes.map((attribute) => ({
        id: attribute.id,
        dimensionId: product.id,
        code: attribute.code,
        name: attribute.name,
      })),
    });
    expect(body.cubes.map((cube) => cube.id)).toEqual(document.cubes.map((cube) => cube.id));
    expect(body.measures.map((measure) => measure.code)).toEqual(['UNITS', 'FORECAST', 'PRICE']);
    expect(body.timeConfiguration).toEqual(document.time);
    expect(body.scenarios.map((scenario) => scenario.code)).toEqual(['BASE']);
    expect(response.headers['etag']).toBe('"m1-model"');
    expect(response.headers['cache-control']).toBe('private, no-cache');

    const unchanged = await get(server, '/api/model', { 'if-none-match': '"m1-model"' });
    expect(unchanged.statusCode).toBe(304);
    expect(unchanged.headers['etag']).toBe('"m1-model"');

    // An admin change moves the version, and the next read sees the new document.
    const renamed = await server.inject({
      method: 'PATCH',
      url: `/api/admin/dimensions/${product?.id ?? ''}`,
      headers: session('admin'),
      payload: { name: 'Products' },
    });
    expect(renamed.statusCode).toBe(200);
    const changed = await get(server, '/api/model', { 'if-none-match': '"m1-model"' });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers['etag']).toBe('"m2-model"');
    const next = AttributeModelResponseSchema.parse(changed.json());
    expect(next.modelVersion).toBe(2);
    expect(next.dimensions.find((d) => d.code === 'PRODUCT')?.name).toBe('Products');
  });

  it('GET /cubes/:id/intersections answers main item positions into the members payload', async () => {
    const document = convertedDemo();
    const server = await start(await memoryStores(document));
    const [cube] = document.cubes;
    if (cube === undefined) {
      throw new Error('the demo has no cube');
    }
    const response = await get(server, `/api/cubes/${cube.id}/intersections`);
    expect(response.statusCode).toBe(200);
    const body = AttributeIntersectionsResponseSchema.parse(response.json());
    expect(body).toMatchObject({
      modelVersion: 1,
      cubeId: cube.id,
      dimensionIds: cube.dimensionIds,
    });
    expect(body.intersections.count).toBe(cube.intersections.ids.length);
    expect(body.intersections.count).toBeGreaterThan(0);
    const etag = `"m1-cube-${cube.id}"`;
    expect(response.headers['etag']).toBe(etag);

    // Each position names a main item in the order `GET /dimensions/:id/members` lists them.
    const itemIds: string[][] = [];
    for (const dimensionId of cube.dimensionIds) {
      const members = await get(server, `/api/dimensions/${dimensionId}/members`);
      expect(members.statusCode).toBe(200);
      itemIds.push(AttributeMembersPayloadSchema.parse(members.json()).ids);
    }
    const positions = decodeIntersections(body.intersections);
    const stride = cube.dimensionIds.length;
    const served = Array.from({ length: body.intersections.count }, (_, row) =>
      cube.dimensionIds
        .map((_, d) => itemIds[d]?.[positions[row * stride + d] as number])
        .join('|'),
    );
    const stored = cube.intersections.ids.map((_, row) =>
      cube.intersections.members.map((column) => column[row]).join('|'),
    );
    expect(new Set(served)).toEqual(new Set(stored));
    expect(served).toHaveLength(stored.length);

    const unchanged = await get(server, `/api/cubes/${cube.id}/intersections`, {
      'if-none-match': etag,
    });
    expect(unchanged.statusCode).toBe(304);
    const missing = await get(server, '/api/cubes/999999/intersections');
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: { code: string } }).error.code).toBe('not_found');
  });

  it('GET /worksheets and /worksheets/:id answer worksheets with row attributes', async () => {
    const document = convertedDemo();
    const server = await start(await memoryStores(document));
    const list = await get(server, '/api/worksheets');
    expect(list.statusCode).toBe(200);
    const worksheets = AttributeWorksheetsResponseSchema.parse(list.json());
    expect(worksheets).toEqual(document.worksheets);
    expect(list.headers['etag']).toBe('"m1-worksheets"');
    const [first] = worksheets;
    if (first === undefined) {
      throw new Error('the demo has no worksheet');
    }
    const dimensionIds = new Set(standardDimensions(document).map((dimension) => dimension.id));
    for (const row of first.rows) {
      expect(dimensionIds.has(row.dimensionId)).toBe(true);
    }

    const one = await get(server, `/api/worksheets/${first.id}`);
    expect(one.statusCode).toBe(200);
    expect(AttributeWorksheetResponseSchema.parse(one.json())).toEqual(first);
    expect(one.headers['etag']).toBe(`"m1-worksheet-${first.id}"`);
    const unchanged = await get(server, `/api/worksheets/${first.id}`, {
      'if-none-match': `"m1-worksheet-${first.id}"`,
    });
    expect(unchanged.statusCode).toBe(304);
    const missing = await get(server, '/api/worksheets/999999');
    expect(missing.statusCode).toBe(404);
    const bad = await get(server, '/api/worksheets/not-an-id');
    expect(bad.statusCode).toBe(400);
  });

  it('needs a session like every read route', async () => {
    const server = await start(await memoryStores(convertedDemo()));
    const response = await server.inject({ method: 'GET', url: '/api/model' });
    expect(response.statusCode).toBe(401);
  });
});

describe('read endpoints on a model in the tree format', () => {
  it('keep answering the tree payloads', async () => {
    const document = buildDemoDocument();
    const server = await start(await memoryStores(document));
    const model = await get(server, '/api/model');
    expect(model.statusCode).toBe(200);
    const body = ModelResponseSchema.parse(model.json());
    expect(AttributeModelResponseSchema.safeParse(model.json()).success).toBe(false);
    expect(body.dimensions.every((dimension) => dimension.levels.length > 0)).toBe(true);
    expect(model.headers['etag']).toBe(`"m${String(document.modelVersion)}-model"`);

    const [cube] = document.cubes;
    const intersections = await get(server, `/api/cubes/${cube?.id ?? ''}/intersections`);
    expect(intersections.statusCode).toBe(200);
    expect(IntersectionsResponseSchema.parse(intersections.json()).cubeId).toBe(cube?.id);

    const list = await get(server, '/api/worksheets');
    expect(list.statusCode).toBe(200);
    const worksheets = WorksheetsResponseSchema.parse(list.json());
    expect(AttributeWorksheetsResponseSchema.safeParse(list.json()).success).toBe(false);
    const one = await get(server, `/api/worksheets/${worksheets[0]?.id ?? ''}`);
    expect(one.statusCode).toBe(200);
    expect(WorksheetResponseSchema.parse(one.json()).id).toBe(worksheets[0]?.id);
  });
});
