import compress from '@fastify/compress';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { AggregatorRegistry } from '@demandpro/aggregation';
import type pg from 'pg';
import { requireAdmin } from './auth/authorization';
import { meRoutes } from './auth/me_routes';
import { CellQueryService, cellRoutes } from './cells';
import { adminModelRoutes, ModelService } from './model';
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
}

/** Responses smaller than this are not worth compressing. */
const COMPRESSION_THRESHOLD_BYTES = 1024;

/**
 * Builds the DemandPro API application.
 *
 * The same instance is served by the local HTTP server (`server.ts`) and by the Lambda adapter
 * (tech spec §15.2). With a database pool it serves the read endpoints of §8.1 under `/api`.
 */
export function buildApp(
  options: FastifyServerOptions = {},
  dependencies: AppDependencies = {},
): FastifyInstance {
  const app = Fastify(options);
  const { pool } = dependencies;
  void app.register(meRoutes);

  if (pool === undefined) {
    app.get('/api/health', async (): Promise<HealthResponse> => ({ status: 'ok' }));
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
  // Model administration (§8.1) is admin-only, whether or not the authorization hook is registered.
  void app.register(adminModelRoutes, {
    service: new ModelService(pool, {
      ...(dependencies.aggregators === undefined
        ? {}
        : {
            isCustomAggregatorRegistered: (name) =>
              dependencies.aggregators?.hasCustom(name) ?? false,
          }),
    }),
    getActor: (request) => request.user?.email ?? (request.sessionUser?.email as string),
    preHandler: requireAdmin,
  });
  return app;
}
