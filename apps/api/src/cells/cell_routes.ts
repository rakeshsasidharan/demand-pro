import {
  CellEditRequestSchema,
  type CellEditRequest,
  type CellEditResult,
  type CellQuery,
  type CellQueryResult,
  type HoldRequest,
  type HoldResult,
  CellQuerySchema,
  HoldRequestSchema,
  createErrorEnvelope,
  validationErrorEnvelope,
} from '@demandpro/domain';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CellRequestError } from './errors';

/** What the routes need of the query, edit and hold services, whichever store backs them. */
export interface CellQueryPort {
  query(query: CellQuery): Promise<CellQueryResult>;
}
export interface CellEditPort {
  edit(request: CellEditRequest, user?: string): Promise<CellEditResult>;
}
export interface HoldPort {
  setHeld(request: HoldRequest, user?: string): Promise<HoldResult>;
}

export interface CellRoutesOptions {
  service: CellQueryPort;
  /** Serves `PATCH /cells`; without it only the query route exists. */
  editService?: CellEditPort;
  /** Serves `POST /holds`; without it the route does not exist. */
  holdService?: HoldPort;
  /** The signed-in user's email for the audit trail; the authentication of #39 provides it. */
  resolveUser?: (request: FastifyRequest) => string | undefined;
  /** Runs before the routes; the authentication of #39 plugs in here. */
  preHandler?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

/**
 * `POST /cells/query` (§8.3), `PATCH /cells` (§8.4) and `POST /holds` (§8.5) under the registered
 * prefix (`/api`).
 */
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
    request.log.error({ err: error }, 'cell request failed');
    return reply.code(500).send(createErrorEnvelope('internal_error', 'Internal server error'));
  });

  app.post('/cells/query', async (request, reply) => {
    const query = CellQuerySchema.parse(request.body);
    reply.header('cache-control', 'no-store');
    return options.service.query(query);
  });

  const { editService } = options;
  if (editService !== undefined) {
    app.patch('/cells', async (request, reply) => {
      const edit = CellEditRequestSchema.parse(request.body);
      reply.header('cache-control', 'no-store');
      return editService.edit(edit, options.resolveUser?.(request));
    });
  }

  const { holdService } = options;
  if (holdService !== undefined) {
    app.post('/holds', async (request, reply) => {
      const hold = HoldRequestSchema.parse(request.body);
      reply.header('cache-control', 'no-store');
      return holdService.setHeld(hold, options.resolveUser?.(request));
    });
  }
};
