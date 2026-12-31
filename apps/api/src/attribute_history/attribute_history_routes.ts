import {
  AttributeHistoryQuerySchema,
  createErrorEnvelope,
  validationErrorEnvelope,
} from '@demandpro/domain';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CellRequestError } from '../cells/errors';
import { AttributeHistoryError, type AttributeHistoryService } from './history_service';

export interface AttributeHistoryRoutesOptions {
  service: Pick<AttributeHistoryService, 'history'>;
}

/**
 * `GET /cells/history` on row paths (tech spec D30, §8.5), under the registered prefix (`/api`).
 * The history trails a commit by about a second, so answers are never cached.
 */
export const attributeHistoryRoutes: FastifyPluginAsync<AttributeHistoryRoutesOptions> = async (
  app: FastifyInstance,
  options: AttributeHistoryRoutesOptions,
) => {
  const { service } = options;
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.code(400).send(validationErrorEnvelope(error));
    }
    if (error instanceof CellRequestError || error instanceof AttributeHistoryError) {
      return reply.code(error.statusCode).send(createErrorEnvelope(error.code, error.message));
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send(createErrorEnvelope('bad_request', (error as Error).message));
    }
    request.log.error({ err: error }, 'history request failed');
    return reply.code(500).send(createErrorEnvelope('internal_error', 'Internal server error'));
  });

  app.get('/cells/history', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = AttributeHistoryQuerySchema.parse(request.query);
    reply.header('cache-control', 'no-store');
    return service.history(query);
  });
};
