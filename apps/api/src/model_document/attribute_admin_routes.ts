import { createHash } from 'node:crypto';
import {
  CreateAttributeDimensionSchema,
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
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from 'fastify';
import { z } from 'zod';
import { ModelError } from '../model/errors';
import { standardDimension } from './attribute_changes';
import type { AttributeModelChangeService, Mutated } from './attribute_change_service';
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

/**
 * The admin endpoints of tech spec §8.1 for attribute dimensions, under `/api/admin`, and
 * `GET /api/dimensions/:id/members` (§8.2). Every mutation answers `{ data, modelVersion }`; a
 * change blocked by D16 answers `409 model_constraint` with the blocking data, a rule broken by
 * the request `422 model_invalid`, a duplicate code `409 duplicate`.
 */
export const attributeAdminRoutes: FastifyPluginAsync<AttributeAdminRoutesOptions> = async (
  app: FastifyInstance,
  options: AttributeAdminRoutesOptions,
) => {
  const { service, getActor } = options;
  if (options.preHandler !== undefined) {
    app.addHook('preHandler', options.preHandler);
  }
  app.setErrorHandler((error, request, reply) => {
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
  });
  const answer = <T>(result: Mutated<T>): { data: T; modelVersion: number } => ({
    data: result.data,
    modelVersion: result.modelVersion,
  });

  // Dimensions
  app.post('/api/admin/dimensions', async (request, reply) => {
    const input = CreateAttributeDimensionSchema.parse(request.body);
    return reply.code(201).send(answer(await service.createDimension(getActor(request), input)));
  });
  app.patch('/api/admin/dimensions/:id', async (request) => {
    const { id } = DimensionParams.parse(request.params);
    const input = UpdateAttributeDimensionSchema.parse(request.body);
    return answer(await service.updateDimension(getActor(request), id, input));
  });
  app.delete('/api/admin/dimensions/:id', async (request) => {
    const { id } = DimensionParams.parse(request.params);
    return answer(await service.deleteDimension(getActor(request), id));
  });

  // Attributes
  app.post('/api/admin/dimensions/:id/attributes', async (request, reply) => {
    const { id } = DimensionParams.parse(request.params);
    const input = CreateAttributeSchema.parse(request.body);
    return reply
      .code(201)
      .send(answer(await service.createAttribute(getActor(request), id, input)));
  });
  app.patch('/api/admin/dimensions/:id/attributes/:attributeId', async (request) => {
    const { id, attributeId } = AttributeParams.parse(request.params);
    const input = UpdateAttributeSchema.parse(request.body);
    return answer(await service.updateAttribute(getActor(request), id, attributeId, input));
  });
  app.delete('/api/admin/dimensions/:id/attributes/:attributeId', async (request) => {
    const { id, attributeId } = AttributeParams.parse(request.params);
    return answer(await service.deleteAttribute(getActor(request), id, attributeId));
  });

  // Main items
  app.post('/api/admin/dimensions/:id/members', async (request, reply) => {
    const { id } = DimensionParams.parse(request.params);
    const input = CreateMainItemSchema.parse(request.body);
    return reply.code(201).send(answer(await service.createMainItem(getActor(request), id, input)));
  });
  app.patch('/api/admin/dimensions/:id/members/:memberId', async (request) => {
    const { id, memberId } = MemberParams.parse(request.params);
    const input = UpdateMainItemSchema.parse(request.body);
    return answer(await service.updateMainItem(getActor(request), id, memberId, input));
  });
  app.delete('/api/admin/dimensions/:id/members/:memberId', async (request) => {
    const { id, memberId } = MemberParams.parse(request.params);
    return answer(await service.deleteMainItem(getActor(request), id, memberId));
  });
  /** A main items file as the body (`{ csv, fileName? }`); the job-based upload of §5 runs the same code. */
  app.post('/api/admin/dimensions/:id/members::import', async (request) => {
    const { id } = DimensionParams.parse(request.params);
    const body = ImportBody.parse(request.body);
    return answer(await service.importMainItems(getActor(request), id, body.csv, body.fileName));
  });

  // Reading main items in the compact format, with an ETag per model version and dimension.
  app.get('/api/dimensions/:id/members', async (request, reply) => {
    const { id } = DimensionParams.parse(request.params);
    const { document, version } = await service.current();
    const { dimension } = standardDimension(document, id);
    const payload = mainItemsPayload(dimension);
    const body = JSON.stringify(payload);
    const etag = `"${createHash('sha1')
      .update(`${String(version)}:${id}:${body}`)
      .digest('hex')}"`;
    reply.header('etag', etag).header('cache-control', 'private, max-age=0, must-revalidate');
    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }
    return reply.type('application/json').send(body);
  });
};
