import compress from '@fastify/compress';
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { AggregatorRegistry } from '@demandpro/aggregation';
import type pg from 'pg';
import { requireAdmin } from './auth/authorization';
import { meRoutes } from './auth/me_routes';
import {
  CellEditService,
  CellQueryService,
  HoldService,
  cellRoutes,
  ModelContextCache,
  OverrideService,
  overrideRoutes,
} from './cells';
import { registerDocumentRoutes, type DocumentStores } from './document_app';
import { importRoutes, type ImportRoutesOptions } from './import_jobs/import_routes';
import { adminModelRoutes, ModelService } from './model';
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
  /** Registers the admin import endpoints (tech spec §8.1). Omitted where there is no imports store. */
  imports?: ImportRoutesOptions;
  /**
   * The S3 + DynamoDB stores (design §2). With them the app serves every route from the model
   * document and the scenario replicas, and `pool` is not used.
   */
  stores?: DocumentStores;
  /** The import endpoints over the jobs of `stores`: everything but the jobs. */
  documentImports?: Omit<ImportRoutesOptions, 'jobs'>;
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
  void app.register(meRoutes);

  if (dependencies.stores !== undefined) {
    registerDocumentRoutes(app, dependencies.stores, {
      ...(dependencies.aggregators === undefined ? {} : { aggregators: dependencies.aggregators }),
      ...(dependencies.resolveUser === undefined ? {} : { resolveUser: dependencies.resolveUser }),
      ...(dependencies.documentImports === undefined
        ? {}
        : { imports: dependencies.documentImports }),
    });
    return app;
  }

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
    aggregators: dependencies.aggregators,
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
    holdService: new HoldService(pool, cubes, {
      contexts,
      log: (event, fields) => app.log.info(fields, event),
    }),
  });
  void app.register(overrideRoutes, {
    prefix: '/api',
    service: new OverrideService(pool, cubes, contexts),
    adminPreHandler: requireAdmin,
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
  if (imports !== undefined) {
    void app.register(importRoutes, imports);
  }
  return app;
}
