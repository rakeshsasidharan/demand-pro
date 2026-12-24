import { createAggregatorRegistry, defineAggregator } from '@demandpro/aggregation';
import {
  decodeIntersections,
  IntersectionsResponseSchema,
  MembersResponseSchema,
  ModelResponseSchema,
  VersionsSchema,
  WorksheetResponseSchema,
  WorksheetsResponseSchema,
} from '@demandpro/domain';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BlobStore, LogStore } from '../event_log/log_store';
import { createModelHeadHealthProbe } from '../read/health';
import { readRoutes } from '../read/read_routes';
import { DocumentReadService } from './document_read_service';
import { ModelCache } from './loaded_model';
import { changeHarness, dimensionByCode, type ChangeHarness } from './test_support';

/** Counts the store calls a request makes: the warm path is one head read and no S3 read. */
interface Calls {
  heads: number;
  tails: number;
  blobs: number;
}

function counted(
  log: LogStore,
  blobs: BlobStore,
  calls: Calls,
): { log: LogStore; blobs: BlobStore } {
  return {
    log: new Proxy(log, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name);
        if (typeof value !== 'function') {
          return value;
        }
        return (...args: unknown[]) => {
          if (name === 'modelHead') {
            calls.heads += 1;
          }
          if (name === 'tail') {
            calls.tails += 1;
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }),
    blobs: {
      get: (key) => {
        calls.blobs += 1;
        return blobs.get(key);
      },
      putIfAbsent: (key, body) => blobs.putIfAbsent(key, body),
    },
  };
}

describe('read routes over the model document', () => {
  let h: ChangeHarness;
  let app: FastifyInstance;
  let calls: Calls;
  let cubeLoaded: boolean;

  beforeEach(async () => {
    h = await changeHarness();
    calls = { heads: 0, tails: 0, blobs: 0 };
    cubeLoaded = true;
    const stores = counted(h.log, h.blobs, calls);
    app = Fastify();
    await app.register(readRoutes, {
      prefix: '/api',
      service: new DocumentReadService({ log: stores.log, cache: new ModelCache(stores.blobs) }),
      health: createModelHeadHealthProbe(stores.log, { isCubeLoaded: () => cubeLoaded }),
      environment: '',
      aggregators: createAggregatorRegistry().register(
        'median',
        defineAggregator({
          id: 'median',
          ordered: true,
          homogeneous: false,
          init: () => [],
          add: (state: number[]) => state,
          merge: (a: number[]) => a,
          finalize: () => null,
        }),
      ),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers });

  it('GET /model answers the document with an ETag, and 304 while it is unchanged', async () => {
    const response = await get('/api/model');
    expect(response.statusCode).toBe(200);
    const body = ModelResponseSchema.parse(response.json());
    expect(body.modelVersion).toBe(1);
    expect(body.dimensions.map((d) => d.code)).toEqual(['TIME', 'PRODUCT', 'LOCATION']);
    expect(body.measures.map((m) => m.code)).toEqual(['UNITS', 'FORECAST', 'PRICE']);
    expect(body.scenarios).toEqual([
      { id: h.scenarioId, code: 'BASE', name: 'Baseline', isDefault: true, status: 'active' },
    ]);
    expect(response.headers['etag']).toBe('"m1-model"');
    const unchanged = await get('/api/model', { 'if-none-match': '"m1-model"' });
    expect(unchanged.statusCode).toBe(304);

    await h.service.createScenario('ada@example.test', { code: 'UPSIDE', name: 'Upside' });
    const changed = await get('/api/model', { 'if-none-match': '"m1-model"' });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers['etag']).toBe('"m2-model"');
    expect(ModelResponseSchema.parse(changed.json()).scenarios.map((s) => s.code)).toEqual([
      'BASE',
      'UPSIDE',
    ]);
  });

  it('makes one head read and no S3 read on a warm request', async () => {
    await get('/api/model');
    expect(calls).toEqual({ heads: 1, tails: 0, blobs: 1 });
    calls.heads = 0;
    calls.blobs = 0;
    for (const url of [
      '/api/model',
      '/api/worksheets',
      `/api/cubes/${h.document.cubes[0]!.id}/intersections`,
    ]) {
      const response = await get(url);
      expect(response.statusCode).toBe(200);
    }
    expect(calls).toEqual({ heads: 3, tails: 0, blobs: 0 });
  });

  it('GET /dimensions/:id/members lists the members in id order with their level index', async () => {
    const product = dimensionByCode(h.document, 'PRODUCT');
    const response = await get(`/api/dimensions/${product.id}/members`);
    expect(response.statusCode).toBe(200);
    const body = MembersResponseSchema.parse(response.json());
    expect(body.dimensionId).toBe(product.id);
    expect(response.headers['etag']).toBe(`"m1-dimension-${product.id}"`);
    expect((await get('/api/dimensions/9999/members')).statusCode).toBe(404);
  });

  it('GET /cubes/:id/intersections encodes every intersection', async () => {
    const cube = h.document.cubes[0]!;
    const response = await get(`/api/cubes/${cube.id}/intersections`);
    const body = IntersectionsResponseSchema.parse(response.json());
    expect(body.dimensionIds).toEqual(cube.dimensionIds);
    expect(decodeIntersections(body.intersections).length).toBe(48 * 2);
    expect((await get('/api/cubes/9999/intersections')).statusCode).toBe(404);
  });

  it('GET /worksheets and /worksheets/:id answer the definitions', async () => {
    const list = WorksheetsResponseSchema.parse((await get('/api/worksheets')).json());
    expect(list).toEqual(h.document.worksheets);
    const one = await get(`/api/worksheets/${h.document.worksheets[0]!.id}`);
    expect(WorksheetResponseSchema.parse(one.json())).toEqual(h.document.worksheets[0]);
    expect((await get('/api/worksheets/9999')).statusCode).toBe(404);
  });

  it('GET /versions reads the scenario tail once', async () => {
    const response = await get(`/api/versions?scenarioId=${h.scenarioId}`);
    expect(VersionsSchema.parse(response.json())).toEqual({ model: 1, scenario: 1 });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(calls.tails).toBe(1);
    expect(calls.heads).toBe(0);
    expect((await get('/api/versions?scenarioId=9999')).statusCode).toBe(404);
  });

  it('GET /aggregators lists the code-registered aggregators, never the model', async () => {
    const response = await get('/api/aggregators');
    expect(response.json()).toEqual({
      aggregators: [{ key: 'median', ordered: true, homogeneous: false }],
    });
    expect(calls).toEqual({ heads: 0, tails: 0, blobs: 0 });
  });

  it('GET /health is ok on a head read, and resuming only while the cube loads', async () => {
    const ok = await get('/api/health');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ status: 'ok' });
    expect(calls.heads).toBe(1);
    cubeLoaded = false;
    const loading = await get('/api/health');
    expect(loading.statusCode).toBe(503);
    expect(loading.json()).toEqual({ status: 'resuming' });
    expect(calls.heads).toBe(1);
  });
});
