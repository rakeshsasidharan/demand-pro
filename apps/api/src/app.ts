import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { importRoutes, type ImportRoutesOptions } from './import_jobs/import_routes';

export interface HealthResponse {
  status: 'ok';
}

/**
 * Builds the DemandPro API application.
 *
 * The same instance is served by the local HTTP server (`server.ts`) and,
 * later, by the Lambda adapter (tech spec §15.2).
 */
export interface AppDependencies {
  /** Registers the admin import endpoints (tech spec §8.1). Omitted where there is no database. */
  readonly imports?: ImportRoutesOptions;
}

export function buildApp(
  options: FastifyServerOptions = {},
  dependencies: AppDependencies = {},
): FastifyInstance {
  const app = Fastify(options);

  app.get('/api/health', async (): Promise<HealthResponse> => ({ status: 'ok' }));

  if (dependencies.imports !== undefined) {
    void app.register(importRoutes, dependencies.imports);
  }

  return app;
}
