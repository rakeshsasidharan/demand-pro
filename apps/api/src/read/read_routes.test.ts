import {
  createAggregatorRegistry,
  defineAggregator,
  type AggregatorRegistry,
} from '@demandpro/aggregation';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { HealthProbe } from './health';
import { etagFor, matchesEtag, readRoutes } from './read_routes';
import type { ReadModelService } from './read_service';

describe('etagFor / matchesEtag', () => {
  it('keys the ETag by model version and resource', () => {
    expect(etagFor('model', 7)).toBe('"m7-model"');
    expect(etagFor('cube-3', 7)).not.toBe(etagFor('cube-4', 7));
    expect(etagFor('model', 8)).not.toBe(etagFor('model', 7));
  });

  it('matches exact, weak, listed and wildcard validators', () => {
    const etag = etagFor('model', 7);
    expect(matchesEtag(undefined, etag)).toBe(false);
    expect(matchesEtag(etag, etag)).toBe(true);
    expect(matchesEtag(`W/${etag}`, etag)).toBe(true);
    expect(matchesEtag(`"other", ${etag}`, etag)).toBe(true);
    expect(matchesEtag('*', etag)).toBe(true);
    expect(matchesEtag('"m6-model"', etag)).toBe(false);
  });
});

function build(service: Partial<ReadModelService>, health: HealthProbe, environment?: string) {
  const app = Fastify();
  void app.register(readRoutes, {
    prefix: '/api',
    service: service as ReadModelService,
    health,
    ...(environment === undefined ? {} : { environment }),
  });
  return app;
}

describe('read routes without a database', () => {
  it('answers 503 resuming, flagged for the metrics, while the probe says resuming', async () => {
    const app = build({}, { check: async () => 'resuming' });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'resuming' });
    expect(response.headers['x-demandpro-resuming']).toBe('1');
    expect(response.headers['retry-after']).toBeDefined();
    await app.close();
  });

  it('answers 200 ok when the probe is healthy', async () => {
    const app = build({}, { check: async () => 'ok' });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('reports the environment name when one is configured, and only when ok', async () => {
    const ok = build({}, { check: async () => 'ok' }, 'dev');
    const okResponse = await ok.inject({ method: 'GET', url: '/api/health' });
    expect(okResponse.json()).toEqual({ status: 'ok', environment: 'dev' });
    await ok.close();
    const resuming = build({}, { check: async () => 'resuming' }, 'dev');
    const resumingResponse = await resuming.inject({ method: 'GET', url: '/api/health' });
    expect(resumingResponse.json()).toEqual({ status: 'resuming' });
    await resuming.close();
  });

  it('does not read the model when If-None-Match matches the current version', async () => {
    const getModel = vi.fn();
    const app = build(
      { currentModelVersion: async () => 4, getModel },
      { check: async () => 'ok' },
    );
    const response = await app.inject({
      method: 'GET',
      url: '/api/model',
      headers: { 'if-none-match': etagFor('model', 4) },
    });
    expect(response.statusCode).toBe(304);
    expect(response.headers['etag']).toBe(etagFor('model', 4));
    expect(response.body).toBe('');
    expect(getModel).not.toHaveBeenCalled();
    await app.close();
  });

  it('answers 304 on the worksheet reads without reading or logging an error', async () => {
    const errors: unknown[] = [];
    const listWorksheets = vi.fn();
    const getWorksheet = vi.fn();
    const app = Fastify({
      logger: {
        level: 'error',
        stream: { write: (line: string) => void errors.push(JSON.parse(line)) },
      },
    });
    void app.register(readRoutes, {
      prefix: '/api',
      service: {
        currentModelVersion: async () => 9,
        listWorksheets,
        getWorksheet,
      } as unknown as ReadModelService,
      health: { check: async () => 'ok' },
    });
    for (const [url, resource] of [
      ['/api/worksheets', 'worksheets'],
      ['/api/worksheets/3', 'worksheet-3'],
    ] as const) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { 'if-none-match': etagFor(resource, 9) },
      });
      expect(response.statusCode, url).toBe(304);
      expect(response.headers['etag']).toBe(etagFor(resource, 9));
      expect(response.body).toBe('');
    }
    expect(listWorksheets).not.toHaveBeenCalled();
    expect(getWorksheet).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    await app.close();
  });

  it('unwraps the worksheet bodies and tags them with the version they were read at', async () => {
    const app = build(
      {
        currentModelVersion: async () => 9,
        listWorksheets: async () => ({ modelVersion: 8, worksheets: [] }),
        getWorksheet: async () => ({ modelVersion: 8, worksheet: { id: 3 } }),
      } as unknown as Partial<ReadModelService>,
      { check: async () => 'ok' },
    );
    const list = await app.inject({ method: 'GET', url: '/api/worksheets' });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([]);
    expect(list.headers['etag']).toBe(etagFor('worksheets', 8));
    const one = await app.inject({ method: 'GET', url: '/api/worksheets/3' });
    expect(one.json()).toEqual({ id: 3 });
    expect(one.headers['etag']).toBe(etagFor('worksheet-3', 8));
    await app.close();
  });

  it('rejects malformed ids and a missing scenarioId with 400', async () => {
    const app = build({ currentModelVersion: async () => 1 }, { check: async () => 'ok' });
    const bad = await app.inject({ method: 'GET', url: '/api/dimensions/abc/members' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('validation_error');
    const missing = await app.inject({ method: 'GET', url: '/api/versions' });
    expect(missing.statusCode).toBe(400);
    await app.close();
  });

  it('runs the preHandler before the read routes but not before /health', async () => {
    const app = Fastify();
    void app.register(readRoutes, {
      prefix: '/api',
      service: { currentModelVersion: async () => 1 } as unknown as ReadModelService,
      health: { check: async () => 'ok' },
      preHandler: async (_request, reply) => {
        await reply.code(401).send({ error: { code: 'unauthenticated', message: 'no' } });
      },
    });
    expect((await app.inject({ method: 'GET', url: '/api/model' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    await app.close();
  });
});

describe('GET /api/aggregators', () => {
  const median = defineAggregator({
    id: 'median',
    ordered: false,
    homogeneous: false,
    init: () => [],
    add: (state: number[]) => state,
    merge: (a: number[]) => a,
    finalize: () => null,
  });

  function buildWith(aggregators?: AggregatorRegistry) {
    const app = Fastify();
    void app.register(readRoutes, {
      prefix: '/api',
      service: {} as ReadModelService,
      health: { check: async () => 'ok' },
      aggregators,
    });
    return app;
  }

  it('lists the registered custom aggregators with their flags, sorted by key', async () => {
    const registry = createAggregatorRegistry().register('median', median);
    const app = buildWith(registry);
    const response = await app.inject({ method: 'GET', url: '/api/aggregators' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      aggregators: [{ key: 'median', ordered: false, homogeneous: false }],
    });
    expect(response.headers['cache-control']).toBe('private, no-cache');
    await app.close();
  });

  it('lists none when no registry is configured', async () => {
    const app = buildWith(undefined);
    const response = await app.inject({ method: 'GET', url: '/api/aggregators' });
    expect(response.json()).toEqual({ aggregators: [] });
    await app.close();
  });
});
