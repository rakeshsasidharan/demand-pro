import {
  AttributeCellDetailQuerySchema,
  AttributeCellEditRequestSchema,
  AttributeCellQuerySchema,
  AttributeHoldRequestSchema,
  type AttributeCellDetail,
  type AttributeCellDetailQuery,
  type AttributeCellEditRequest,
  type AttributeCellQuery,
  type AttributeCellQueryResult,
  type AttributeHoldRequest,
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

/** The same three services on row paths, for a model in the attribute format (D28). */
export interface AttributeCellPorts {
  query(query: AttributeCellQuery): Promise<AttributeCellQueryResult>;
  edit(request: AttributeCellEditRequest, user?: string): Promise<CellEditResult>;
  setHeld(request: AttributeHoldRequest, user?: string): Promise<HoldResult>;
}

export interface CellRoutesOptions {
  service: CellQueryPort;
  /**
   * Serves the requests whose rows, edits or cells name row paths (`path`) instead of members.
   * Without it every request is read as a tree request.
   */
  attributeService?: AttributeCellPorts;
  /** Serves `GET /cells/detail`, the override and hold detail of one cell; without it the route does not exist. */
  detailService?: { detail(query: AttributeCellDetailQuery): Promise<AttributeCellDetail> };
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
 * Whether a request body is in the row-path shape (tech spec §8.3): its `list` items carry a
 * `path`. An empty query is one when it has no `slicers`, which only the tree shape has.
 */
export function isPathRequest(body: unknown, list: 'rows' | 'edits' | 'cells'): boolean {
  if (body === null || typeof body !== 'object') {
    return false;
  }
  const items = (body as Record<string, unknown>)[list];
  if (!Array.isArray(items)) {
    return false;
  }
  if (items.length === 0) {
    return list === 'rows' && !('slicers' in body);
  }
  return items.some((item) => item !== null && typeof item === 'object' && 'path' in item);
}

/**
 * `POST /cells/query` (§8.3), `PATCH /cells` (§8.4) and `POST /holds` (§8.5) under the registered
 * prefix (`/api`). A body in the row-path shape goes to the attribute services.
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

  const { attributeService } = options;
  app.post('/cells/query', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (attributeService !== undefined && isPathRequest(request.body, 'rows')) {
      return attributeService.query(AttributeCellQuerySchema.parse(request.body));
    }
    return options.service.query(CellQuerySchema.parse(request.body));
  });

  const { detailService } = options;
  if (detailService !== undefined) {
    // Read on demand for a hovered or focused marker, so it is never cached.
    app.get('/cells/detail', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      return detailService.detail(AttributeCellDetailQuerySchema.parse(request.query));
    });
  }

  const { editService } = options;
  if (editService !== undefined) {
    app.patch('/cells', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const user = options.resolveUser?.(request);
      if (attributeService !== undefined && isPathRequest(request.body, 'edits')) {
        return attributeService.edit(AttributeCellEditRequestSchema.parse(request.body), user);
      }
      return editService.edit(CellEditRequestSchema.parse(request.body), user);
    });
  }

  const { holdService } = options;
  if (holdService !== undefined) {
    app.post('/holds', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const user = options.resolveUser?.(request);
      if (attributeService !== undefined && isPathRequest(request.body, 'cells')) {
        return attributeService.setHeld(AttributeHoldRequestSchema.parse(request.body), user);
      }
      return holdService.setHeld(HoldRequestSchema.parse(request.body), user);
    });
  }
};
