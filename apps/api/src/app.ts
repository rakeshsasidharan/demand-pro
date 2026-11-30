import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

export interface HealthResponse {
  status: 'ok';
}

/**
 * Builds the DemandPro API application.
 *
 * The same instance is served by the local HTTP server (`server.ts`) and,
 * later, by the Lambda adapter (tech spec §15.2).
 */
export function buildApp(options: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify(options);

  app.get('/api/health', async (): Promise<HealthResponse> => ({ status: 'ok' }));

  return app;
}
