import compress from '@fastify/compress';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { AggregatorRegistry } from '@demandpro/aggregation';
import type pg from 'pg';
import { CellQueryService, cellRoutes } from './cells';
import { importRoutes, type ImportRoutesOptions } from './import_jobs/import_routes';
import { createDatabaseHealthProbe, readRoutes, ReadService, type HealthProbe } from './read';

export interface HealthResponse {
  status: 'ok';
}

export interface AppDependencies {
  /** The database. Without it only the liveness check is served. */
  pool?: pg.Pool;
  /** Overrides the database health probe (for example once the cube loads, #43). */
  health?: HealthProbe;
  /** Aggregators the model's measures may name as `custom`. Built-ins are always available. */
  aggregators?: AggregatorRegistry;
  /** Registers the admin import endpoints (tech spec §8.1). Omitted where there is no imports store. */
  imports?: ImportRoutesOptions;
}

/** Responses smaller than this are not worth compressing. */
const COMPRESSION_THRESHOLD_BYTES = 1024;

/**
 * Builds the DemandPro API application.
 *
 * The same instance is served by the local HTTP server (`server.ts`) and by the Lambda adapter
 * (tech spec §15.2). With a database pool it serves the read endpoints of §8.1 under `/api`.
 * The admin import endpoints are registered whenever `imports` is given.
 */
export function buildApp(
  options: FastifyServerOptions = {},
  dependencies: AppDependencies = {},
): FastifyInstance {
  const app = Fastify(options);
  const { pool, imports } = dependencies;

  if (pool === undefined) {
    app.get('/api/health', async (): Promise<HealthResponse> => ({ status: 'ok' }));
    if (imports !== undefined) {
      void app.register(importRoutes, imports);
    }
    return app;
  }

  // Brotli for clients that accept it, gzip otherwise.
  void app.register(compress, {
    global: true,
    threshold: COMPRESSION_THRESHOLD_BYTES,
    encodings: ['br', 'gzip'],
  });
  void app.register(readRoutes, {
    prefix: '/api',
    service: new ReadService(pool),
    health: dependencies.health ?? createDatabaseHealthProbe(pool),
  });
  void app.register(cellRoutes, {
    prefix: '/api',
    service: new CellQueryService(pool, dependencies.aggregators),
  });
  if (imports !== undefined) {
    void app.register(importRoutes, imports);
  }
  return app;
}
