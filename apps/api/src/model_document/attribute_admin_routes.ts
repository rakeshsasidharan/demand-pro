import { createHash } from 'node:crypto';
import {
  CreateAttributeDimensionSchema,
  encodeMembers,
  type CompactMembers,
  CreateAttributeSchema,
  CreateMainItemSchema,
  UpdateAttributeDimensionSchema,
  UpdateAttributeSchema,
  UpdateMainItemSchema,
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
import { ModelError } from '../model/errors';
import { standardDimension } from './attribute_changes';
import type { AttributeModelChangeService, Mutated } from './attribute_change_service';
import { TIME_LEVELS, type TimeAttributeDimension } from './attribute_document';
import { mainItemsPayload } from './attribute_members_payload';

export interface AttributeAdminRoutesOptions {
  service: AttributeModelChangeService;
  /** The signed-in user the change is recorded for. */
  getActor: (request: FastifyRequest) => string;
  /** Runs before every admin route (the admin authorization plugs in here). */
  preHandler?: preHandlerAsyncHookHandler;
}

const Id = z.string().min(1);
const DimensionParams = z.strictObject({ id: Id });
const AttributeParams = z.strictObject({ id: Id, attributeId: Id });
const MemberParams = z.strictObject({ id: Id, memberId: Id });
const ImportBody = z.strictObject({ csv: z.string(), fileName: z.string().min(1).optional() });

export type AdminHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** One admin route of the attribute model. `shared` routes have a tree twin on the same path. */
export interface AttributeAdminRoute {
  readonly method: 'POST' | 'PATCH' | 'DELETE' | 'GET';
  readonly url: string;
  readonly shared: boolean;
  readonly handler: AdminHandler;
}

const answer = <T>(result: Mutated<T>): { data: T; modelVersion: number } => ({
  data: result.data,
  modelVersion: result.modelVersion,
});

/** Maps the errors of the admin routes to `{ error: { code, message, details? } }`. */
export function adminErrorHandler(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (error instanceof z.ZodError) {
    return reply.code(400).send(validationErrorEnvelope(error));
  }
  if (error instanceof ModelError) {
    return reply
      .code(error.statusCode)
      .send(createErrorEnvelope(error.code, error.message, error.details));
  }
  const status = (error as { statusCode?: number }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send(createErrorEnvelope('bad_request', (error as Error).message));
  }
  request.log.error({ err: error }, 'admin request failed');
  return reply.code(500).send(createErrorEnvelope('internal_error', 'Internal server error'));
}

/**
 * The admin endpoints of tech spec §8.1 for attribute dimensions, under `/api/admin`. Every
 * mutation answers `{ data, modelVersion }`; a change blocked by D16 answers `409
 * model_constraint` with the blocking data, a rule broken by the request `422 model_invalid`, a
 * duplicate code `409 duplicate`. The dimension and member routes share their paths with the
 * tree model's (`shared`); `adminModelRoutes` picks one by the head's format.
 */
export function attributeAdminTable(
  service: AttributeModelChangeService,
  getActor: (request: FastifyRequest) => string,
): AttributeAdminRoute[] {
  return [
    // Dimensions
    {
      method: 'POST',
      url: '/api/admin/dimensions',
      shared: true,
      handler: async (request, reply) => {
        const input = CreateAttributeDimensionSchema.parse(request.body);
        return reply
          .code(201)
          .send(answer(await service.createDimension(getActor(request), input)));
      },
    },
    {
      method: 'PATCH',
      url: '/api/admin/dimensions/:id',
      shared: true,
      handler: async (request) => {
        const { id } = DimensionParams.parse(request.params);
        const input = UpdateAttributeDimensionSchema.parse(request.body);
        return answer(await service.updateDimension(getActor(request), id, input));
      },
    },
    {
      method: 'DELETE',
      url: '/api/admin/dimensions/:id',
      shared: true,
      handler: async (request) => {
        const { id } = DimensionParams.parse(request.params);
        return answer(await service.deleteDimension(getActor(request), id));
      },
    },
    // Attributes
    {
      method: 'POST',
      url: '/api/admin/dimensions/:id/attributes',
      shared: false,
      handler: async (request, reply) => {
        const { id } = DimensionParams.parse(request.params);
        const input = CreateAttributeSchema.parse(request.body);
        return reply
          .code(201)
          .send(answer(await service.createAttribute(getActor(request), id, input)));
      },
    },
    {
      method: 'PATCH',
      url: '/api/admin/dimensions/:id/attributes/:attributeId',
      shared: false,
      handler: async (request) => {
        const { id, attributeId } = AttributeParams.parse(request.params);
        const input = UpdateAttributeSchema.parse(request.body);
        return answer(await service.updateAttribute(getActor(request), id, attributeId, input));
      },
    },
    {
      method: 'DELETE',
      url: '/api/admin/dimensions/:id/attributes/:attributeId',
      shared: false,
      handler: async (request) => {
        const { id, attributeId } = AttributeParams.parse(request.params);
        return answer(await service.deleteAttribute(getActor(request), id, attributeId));
      },
    },
    // Main items
    {
      method: 'POST',
      url: '/api/admin/dimensions/:id/members',
      shared: true,
      handler: async (request, reply) => {
        const { id } = DimensionParams.parse(request.params);
        const input = CreateMainItemSchema.parse(request.body);
        return reply
          .code(201)
          .send(answer(await service.createMainItem(getActor(request), id, input)));
      },
    },
    {
      method: 'PATCH',
      url: '/api/admin/dimensions/:id/members/:memberId',
      shared: true,
      handler: async (request) => {
        const { id, memberId } = MemberParams.parse(request.params);
        const input = UpdateMainItemSchema.parse(request.body);
        return answer(await service.updateMainItem(getActor(request), id, memberId, input));
      },
    },
    {
      method: 'DELETE',
      url: '/api/admin/dimensions/:id/members/:memberId',
      shared: true,
      handler: async (request) => {
        const { id, memberId } = MemberParams.parse(request.params);
        return answer(await service.deleteMainItem(getActor(request), id, memberId));
      },
    },
    /** A main items file as the body (`{ csv, fileName? }`); the import job runs the same code. */
    {
      method: 'POST',
      url: '/api/admin/dimensions/:id/members::import',
      shared: false,
      handler: async (request) => {
        const { id } = DimensionParams.parse(request.params);
        const body = ImportBody.parse(request.body);
        return answer(
          await service.importMainItems(getActor(request), id, body.csv, body.fileName),
        );
      },
    },
  ];
}

/**
 * `GET /api/dimensions/:id/members` on the attribute model (§8.2): a standard dimension's main
 * items in the compact columnar format, the time dimension's members in the tree compact format,
 * with an ETag per model version and dimension.
 */
export async function serveAttributeMembers(
  service: Pick<AttributeModelChangeService, 'current'>,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<unknown> {
  const { id } = DimensionParams.parse(request.params);
  const { document, version } = await service.current();
  const found = document.dimensions.find((candidate) => candidate.id === id);
  const payload =
    found?.kind === 'time'
      ? { modelVersion: version, dimensionId: id, members: timeMembersOf(found) }
      : mainItemsPayload(standardDimension(document, id).dimension);
  const body = JSON.stringify(payload);
  const etag = `"${createHash('sha1')
    .update(`${String(version)}:${id}:${body}`)
    .digest('hex')}"`;
  reply.header('etag', etag).header('cache-control', 'private, max-age=0, must-revalidate');
  if (request.headers['if-none-match'] === etag) {
    return reply.code(304).send();
  }
  return reply.type('application/json').send(body);
}

/** The time dimension's members as `encodeMembers` takes them: years at level 1 to weeks at 4. */
export function timeMembersOf(dimension: TimeAttributeDimension): CompactMembers {
  const { members } = dimension;
  const parents = new Set(members.parentIds.filter((id): id is string => id !== null));
  return encodeMembers(
    members.ids.map((id, row) => ({
      id,
      code: members.codes[row] as string,
      name: members.names[row] as string,
      parentId: members.parentIds[row] ?? undefined,
      levelIndex: TIME_LEVELS.indexOf(members.levels[row] as (typeof TIME_LEVELS)[number]) + 1,
      sortOrder: members.sortOrders[row] as number,
      isLeaf: !parents.has(id),
      attributes: {
        startDate: members.startDates[row] ?? null,
        endDate: members.endDates[row] ?? null,
        status: members.statuses[row] ?? null,
      },
    })),
  );
}

/** Registers every attribute admin route on its own, and `GET /api/dimensions/:id/members`. */
export const attributeAdminRoutes: FastifyPluginAsync<AttributeAdminRoutesOptions> = async (
  app: FastifyInstance,
  options: AttributeAdminRoutesOptions,
) => {
  const { service, getActor } = options;
  if (options.preHandler !== undefined) {
    app.addHook('preHandler', options.preHandler);
  }
  app.setErrorHandler(adminErrorHandler);
  for (const route of attributeAdminTable(service, getActor)) {
    app.route({ method: route.method, url: route.url, handler: route.handler });
  }
  app.get('/api/dimensions/:id/members', (request, reply) =>
    serveAttributeMembers(service, request, reply),
  );
};
