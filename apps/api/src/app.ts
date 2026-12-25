import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { AggregatorRegistry } from '@demandpro/aggregation';
import { meRoutes } from './auth/me_routes';
import { registerDocumentRoutes, type DocumentStores } from './document_app';
import type { ImportRoutesOptions } from './import_jobs/import_routes';

export interface HealthResponse {
  status: 'ok';
}

export interface AppDependencies {
  /**
   * The S3 + DynamoDB stores (design §2). Without them only the liveness check is served.
   */
  stores?: DocumentStores;
  /** Aggregators the model's measures may name as `custom`. Built-ins are always available. */
  aggregators?: AggregatorRegistry;
  /** The signed-in user's email for the audit trail of edits (#39 provides it). */
  resolveUser?: (request: FastifyRequest) => string | undefined;
  /**
   * Registers the admin import endpoints (tech spec §8.1) over the jobs of `stores`. Omitted
   * where there is no imports store.
   */
  imports?: Omit<ImportRoutesOptions, 'jobs'>;
}

/**
 * Builds the DemandPro API application.
 *
 * The same instance is served by the local HTTP server (`server.ts`) and by the Lambda adapter
 * (tech spec §15.2). With the stores it serves the endpoints of §8 under `/api`; without them
 * only `GET /api/health`.
 */
export function buildApp(
  options: FastifyServerOptions = {},
  dependencies: AppDependencies = {},
): FastifyInstance {
  const app = Fastify(options);
  void app.register(meRoutes);

  if (dependencies.stores === undefined) {
    app.get('/api/health', async (): Promise<HealthResponse> => ({ status: 'ok' }));
    return app;
  }
  registerDocumentRoutes(app, dependencies.stores, {
    ...(dependencies.aggregators === undefined ? {} : { aggregators: dependencies.aggregators }),
    ...(dependencies.resolveUser === undefined ? {} : { resolveUser: dependencies.resolveUser }),
    ...(dependencies.imports === undefined ? {} : { imports: dependencies.imports }),
  });
  return app;
}
