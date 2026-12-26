import { createAggregatorRegistry } from '@demandpro/aggregation';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { createModelHeadHealthProbe } from '../read/health';
import { readRoutes } from '../read/read_routes';
import { DocumentReadService } from './document_read_service';
import { emptyModelDocument } from './empty_document';
import { ModelCache } from './loaded_model';
import { validateDocument } from './validate_document';

describe('read routes on an environment with no model document', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const log = new MemoryLogStore();
    const blobs = new MemoryBlobStore();
    app = Fastify();
    await app.register(readRoutes, {
      prefix: '/api',
      service: new DocumentReadService({ log, cache: new ModelCache(blobs) }),
      health: createModelHeadHealthProbe(log, { isCubeLoaded: () => true }),
      environment: '',
      aggregators: createAggregatorRegistry(),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('answers the model with only the time dimension and empty lists', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/model' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.cubes).toEqual([]);
    expect(body.measures).toEqual([]);
    expect(body.scenarios).toEqual([]);
    expect(body.dimensions.map((d: { kind: string }) => d.kind)).toEqual(['time']);
  });

  it('answers the worksheets as an empty list', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/worksheets' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });
});

describe('the empty model document', () => {
  it('passes the document validators', () => {
    expect(() => validateDocument(emptyModelDocument(1))).not.toThrow();
  });
});
