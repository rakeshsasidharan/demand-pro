import {
  AttributeHistoryQuerySchema,
  CellHistoryQuerySchema,
  CreateOverrideReasonSchema,
  DbIdSchema,
  UpdateOverrideReasonSchema,
  createErrorEnvelope,
  validationErrorEnvelope,
} from '@demandpro/domain';
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from 'fastify';
import { z } from 'zod';
import {
  AttributeHistoryError,
  type AttributeHistoryService,
} from '../attribute_history/history_service';
import { CellRequestError } from './errors';
import type { OverridePort } from './document_override_service';

export interface OverrideRoutesOptions {
  service: OverridePort;
  /**
   * Serves `GET /cells/history` for a row path (tech spec D30): a query with a `path` goes here,
   * one with `members` to the tree history of `service`.
   */
  attributeHistory?: Pick<AttributeHistoryService, 'history'>;
  /** Runs before the admin routes only (reason code management is admin-only, D12). */
  adminPreHandler?: preHandlerAsyncHookHandler;
}

const IdParams = z.strictObject({ id: DbIdSchema });

/**
 * `GET /cells/history` (on members or on a row path), `GET /override-reasons` and the admin
 * management of reason codes (tech spec §8.5), under the registered prefix (`/api`). Codes are deactivated, never deleted.
 */
export const overrideRoutes: FastifyPluginAsync<OverrideRoutesOptions> = async (
  app: FastifyInstance,
  options: OverrideRoutesOptions,
) => {
  const { service, adminPreHandler, attributeHistory } = options;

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
    request.log.error({ err: error }, 'override request failed');
    return reply.code(500).send(createErrorEnvelope('internal_error', 'Internal server error'));
  });

  // The history trails a commit by about a second (see CellHistoryResultSchema).
  app.get('/cells/history', async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const raw = request.query;
    if (
      attributeHistory !== undefined &&
      raw !== null &&
      typeof raw === 'object' &&
      'path' in raw
    ) {
      return attributeHistory.history(AttributeHistoryQuerySchema.parse(raw));
    }
    return service.history(CellHistoryQuerySchema.parse(raw));
  });

  app.get('/override-reasons', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return { reasons: await service.listReasons({ activeOnly: true }) };
  });

  const admin = adminPreHandler === undefined ? {} : { preHandler: adminPreHandler };
  app.get('/admin/override-reasons', admin, async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return { reasons: await service.listReasons({ activeOnly: false }) };
  });
  app.post('/admin/override-reasons', admin, async (request, reply) => {
    const input = CreateOverrideReasonSchema.parse(request.body);
    return reply.code(201).send({ data: await service.createReason(input) });
  });
  app.patch('/admin/override-reasons/:id', admin, async (request) => {
    const { id } = IdParams.parse(request.params);
    const input = UpdateOverrideReasonSchema.parse(request.body);
    return { data: await service.updateReason(id, input) };
  });
};
