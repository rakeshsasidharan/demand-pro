import compress from '@fastify/compress';
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { AggregatorRegistry } from '@demandpro/aggregation';
import type pg from 'pg';
import { CellEditService, CellQueryService, cellRoutes, ModelContextCache } from './cells';
import { createDatabaseHealthProbe, readRoutes, ReadService, type HealthProbe } from './read';
import { CubeRegistry, InMemorySnapshotStore, type SnapshotStore } from './snapshot';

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
  /**
   * Where cube snapshots live (S3 in AWS, a directory in development). Without one the cubes
   * are always built from the database.
   */
  snapshotStore?: SnapshotStore;
  /** The signed-in user's email for the audit trail of edits (#39 provides it). */
  resolveUser?: (request: FastifyRequest) => string | undefined;
  /** The cubes this instance holds. Defaults to a registry over `snapshotStore`. */
  cubes?: CubeRegistry;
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
  const cubes =
    dependencies.cubes ??
    new CubeRegistry({
      pool,
      store: dependencies.snapshotStore ?? new InMemorySnapshotStore(),
      cubeOptions:
        dependencies.aggregators === undefined ? {} : { registry: dependencies.aggregators },
      log: (event, fields) => app.log.info(fields, event),
    });
  const contexts = new ModelContextCache(pool);
  void app.register(cellRoutes, {
    prefix: '/api',
    service: new CellQueryService(pool, cubes, dependencies.aggregators, contexts),
    ...(dependencies.resolveUser === undefined ? {} : { resolveUser: dependencies.resolveUser }),
    editService: new CellEditService(pool, cubes, {
      ...(dependencies.aggregators === undefined ? {} : { registry: dependencies.aggregators }),
      contexts,
      log: (event, fields) => app.log.info(fields, event),
    }),
  });
  return app;
}
