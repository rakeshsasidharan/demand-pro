import { CellQuerySchema, createErrorEnvelope, validationErrorEnvelope } from '@demandpro/domain';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { CellQueryService } from './cell_query_service';
import { CellRequestError } from './errors';

export interface CellRoutesOptions {
  service: CellQueryService;
  /** Runs before the routes; the authentication of #39 plugs in here. */
  preHandler?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

/** `POST /cells/query` under the registered prefix (`/api`), tech spec §8.3. */
export const cellRoutes: FastifyPluginAsync<CellRoutesOptions> = async (
  app: FastifyInstance,
  options: CellRoutesOptions,
) => {
  if (options.preHandler !== undefined) {
    app.addHook('preHandler', options.preHandler);
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.code(400).send(validationErrorEnvelope(error));
    }
    if (error instanceof CellRequestError) {
      return reply.code(error.statusCode).send(createErrorEnvelope(error.code, error.message));
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send(createErrorEnvelope('bad_request', (error as Error).message));
    }
    request.log.error({ err: error }, 'cell query failed');
    return reply.code(500).send(createErrorEnvelope('internal_error', 'Internal server error'));
  });

  app.post('/cells/query', async (request, reply) => {
    const query = CellQuerySchema.parse(request.body);
    reply.header('cache-control', 'no-store');
    return options.service.query(query);
  });
};
