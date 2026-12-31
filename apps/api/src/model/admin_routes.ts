import {
  CopyScenarioSchema,
  CreateCubeSchema,
  CreateDimensionSchema,
  CreateLevelSchema,
  CreateMeasureSchema,
  CreateMemberSchema,
  CreateScenarioSchema,
  CreateWorksheetSchema,
  DbIdSchema,
  DeleteMemberQuerySchema,
  GenerateIntersectionsSchema,
  ReorderLevelsSchema,
  ReorderMembersSchema,
  UpdateCubeSchema,
  UpdateDimensionSchema,
  UpdateLevelSchema,
  UpdateMeasureSchema,
  UpdateMemberSchema,
  UpdateScenarioSchema,
  UpdateTimeConfigurationSchema,
  UpdateWorksheetSchema,
} from '@demandpro/domain';
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from 'fastify';
import { z } from 'zod';
import type { AttributeModelChangeService } from '../model_document/attribute_change_service';
import {
  adminErrorHandler,
  attributeAdminTable,
  type AdminHandler,
  type AttributeAdminRoute,
} from '../model_document/attribute_admin_routes';
import type { AdminModelService, Mutated } from './service_types';

export type { AdminModelService };

export interface AdminRoutesOptions {
  service: AdminModelService;
  /** The signed-in user the change is recorded for (the change log and audit trail). */
  getActor: (request: FastifyRequest) => string;
  /** Runs before every admin route; the admin authorization of #19 plugs in here. */
  preHandler?: preHandlerAsyncHookHandler;
  /**
   * The attribute model's admin changes (tech spec §4.6, D27). With it, the routes the two
   * models share (dimensions, members, time, cubes, measures, worksheets and scenarios) serve
   * whichever format the head is in, and the attribute-only routes (attributes, the main items
   * file) are registered too. A tree-only route (levels, member reorder) on an attribute head
   * answers `409 model_converted`.
   */
  attribute?: { readonly service: AttributeModelChangeService };
}

const IdParams = z.strictObject({ id: DbIdSchema });
const MemberParams = z.strictObject({ id: DbIdSchema, memberId: DbIdSchema });
const LevelParams = z.strictObject({ id: DbIdSchema, levelId: DbIdSchema });

/**
 * The admin endpoints of tech spec §8.1 under `/api/admin`. Every body is validated with Zod;
 * every mutation answers `{ data, modelVersion }`, and a change blocked by D16 answers
 * `409 model_constraint` with the blocking data in `error.details.blocking`.
 */
export const adminModelRoutes: FastifyPluginAsync<AdminRoutesOptions> = async (
  app: FastifyInstance,
  options: AdminRoutesOptions,
) => {
  const { service, getActor } = options;
  if (options.preHandler !== undefined) {
    app.addHook('preHandler', options.preHandler);
  }

  app.setErrorHandler(adminErrorHandler);

  const attributeRoutes: AttributeAdminRoute[] =
    options.attribute === undefined ? [] : attributeAdminTable(options.attribute.service, getActor);
  const sharedRoutes = new Map(
    attributeRoutes
      .filter((route) => route.shared)
      .map((route) => [`${route.method} ${route.url}`, route.handler]),
  );
  const documents = options.attribute?.service.documents;
  /** The tree handler, or the attribute one when the head is in the attribute format. */
  const either = (method: AttributeAdminRoute['method'], url: string, tree: AdminHandler) => {
    const attribute = sharedRoutes.get(`${method} ${url}`);
    if (attribute === undefined || documents === undefined) {
      return tree;
    }
    return async (request: FastifyRequest, res: FastifyReply): Promise<unknown> =>
      (await documents.isAttributeHead()) ? attribute(request, res) : tree(request, res);
  };

  const reply = <T>(result: Mutated<T>): { data: T; modelVersion: number } => ({
    data: result.data,
    modelVersion: result.modelVersion,
  });

  // Dimensions and levels
  app.post(
    '/api/admin/dimensions',
    either('POST', '/api/admin/dimensions', async (request, res) => {
      const input = CreateDimensionSchema.parse(request.body);
      return res.code(201).send(reply(await service.createDimension(getActor(request), input)));
    }),
  );
  app.patch(
    '/api/admin/dimensions/:id',
    either('PATCH', '/api/admin/dimensions/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      const input = UpdateDimensionSchema.parse(request.body);
      return reply(await service.updateDimension(getActor(request), id, input));
    }),
  );
  app.delete(
    '/api/admin/dimensions/:id',
    either('DELETE', '/api/admin/dimensions/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      return reply(await service.deleteDimension(getActor(request), id));
    }),
  );
  app.post('/api/admin/dimensions/:id/levels', async (request, res) => {
    const { id } = IdParams.parse(request.params);
    const input = CreateLevelSchema.parse(request.body);
    return res.code(201).send(reply(await service.addLevel(getActor(request), id, input)));
  });
  app.patch('/api/admin/dimensions/:id/levels/:levelId', async (request) => {
    const { id, levelId } = LevelParams.parse(request.params);
    const input = UpdateLevelSchema.parse(request.body);
    return reply(await service.renameLevel(getActor(request), id, levelId, input.name));
  });
  app.post('/api/admin/dimensions/:id/levels::reorder', async (request) => {
    const { id } = IdParams.parse(request.params);
    const input = ReorderLevelsSchema.parse(request.body);
    return reply(await service.reorderLevels(getActor(request), id, input));
  });
  app.delete('/api/admin/dimensions/:id/levels/:levelId', async (request) => {
    const { id, levelId } = LevelParams.parse(request.params);
    return reply(await service.deleteLevel(getActor(request), id, levelId));
  });

  // Members
  app.post(
    '/api/admin/dimensions/:id/members',
    either('POST', '/api/admin/dimensions/:id/members', async (request, res) => {
      const { id } = IdParams.parse(request.params);
      const input = CreateMemberSchema.parse(request.body);
      return res.code(201).send(reply(await service.createMember(getActor(request), id, input)));
    }),
  );
  app.post('/api/admin/dimensions/:id/members::reorder', async (request) => {
    const { id } = IdParams.parse(request.params);
    const input = ReorderMembersSchema.parse(request.body);
    return reply(await service.reorderMembers(getActor(request), id, input));
  });
  app.patch(
    '/api/admin/dimensions/:id/members/:memberId',
    either('PATCH', '/api/admin/dimensions/:id/members/:memberId', async (request) => {
      const { id, memberId } = MemberParams.parse(request.params);
      const input = UpdateMemberSchema.parse(request.body);
      return reply(await service.updateMember(getActor(request), id, memberId, input));
    }),
  );
  app.delete(
    '/api/admin/dimensions/:id/members/:memberId',
    either('DELETE', '/api/admin/dimensions/:id/members/:memberId', async (request) => {
      const { id, memberId } = MemberParams.parse(request.params);
      const { cascade } = DeleteMemberQuerySchema.parse(request.query);
      return reply(await service.deleteMember(getActor(request), id, memberId, cascade));
    }),
  );

  // Time
  app.put(
    '/api/admin/time-configuration',
    either('PUT', '/api/admin/time-configuration', async (request) => {
      const input = UpdateTimeConfigurationSchema.parse(request.body);
      return reply(await service.updateTimeConfiguration(getActor(request), input));
    }),
  );

  // Cubes
  app.post(
    '/api/admin/cubes',
    either('POST', '/api/admin/cubes', async (request, res) => {
      const input = CreateCubeSchema.parse(request.body);
      return res.code(201).send(reply(await service.createCube(getActor(request), input)));
    }),
  );
  app.patch(
    '/api/admin/cubes/:id',
    either('PATCH', '/api/admin/cubes/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      const input = UpdateCubeSchema.parse(request.body);
      return reply(await service.updateCube(getActor(request), id, input));
    }),
  );
  app.delete(
    '/api/admin/cubes/:id',
    either('DELETE', '/api/admin/cubes/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      return reply(await service.deleteCube(getActor(request), id));
    }),
  );
  app.post(
    '/api/admin/cubes/:id/intersections::generate',
    either('POST', '/api/admin/cubes/:id/intersections::generate', async (request) => {
      const { id } = IdParams.parse(request.params);
      const input = GenerateIntersectionsSchema.parse(request.body);
      return reply(await service.generateIntersections(getActor(request), id, input));
    }),
  );

  // Measures
  app.post(
    '/api/admin/measures',
    either('POST', '/api/admin/measures', async (request, res) => {
      const input = CreateMeasureSchema.parse(request.body);
      return res.code(201).send(reply(await service.createMeasure(getActor(request), input)));
    }),
  );
  app.patch(
    '/api/admin/measures/:id',
    either('PATCH', '/api/admin/measures/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      const input = UpdateMeasureSchema.parse(request.body);
      return reply(await service.updateMeasure(getActor(request), id, input));
    }),
  );
  app.delete(
    '/api/admin/measures/:id',
    either('DELETE', '/api/admin/measures/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      return reply(await service.deleteMeasure(getActor(request), id));
    }),
  );

  // Worksheets
  app.post(
    '/api/admin/worksheets',
    either('POST', '/api/admin/worksheets', async (request, res) => {
      const input = CreateWorksheetSchema.parse(request.body);
      return res.code(201).send(reply(await service.createWorksheet(getActor(request), input)));
    }),
  );
  app.patch(
    '/api/admin/worksheets/:id',
    either('PATCH', '/api/admin/worksheets/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      const input = UpdateWorksheetSchema.parse(request.body);
      return reply(await service.updateWorksheet(getActor(request), id, input));
    }),
  );
  app.delete(
    '/api/admin/worksheets/:id',
    either('DELETE', '/api/admin/worksheets/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      return reply(await service.deleteWorksheet(getActor(request), id));
    }),
  );

  // Scenarios
  app.post(
    '/api/admin/scenarios',
    either('POST', '/api/admin/scenarios', async (request, res) => {
      const input = CreateScenarioSchema.parse(request.body);
      return res.code(201).send(reply(await service.createScenario(getActor(request), input)));
    }),
  );
  app.patch(
    '/api/admin/scenarios/:id',
    either('PATCH', '/api/admin/scenarios/:id', async (request) => {
      const { id } = IdParams.parse(request.params);
      const input = UpdateScenarioSchema.parse(request.body);
      return reply(await service.updateScenario(getActor(request), id, input));
    }),
  );
  app.post(
    '/api/admin/scenarios/:id(\\d+)::copy',
    either('POST', '/api/admin/scenarios/:id(\\d+)::copy', async (request, res) => {
      const { id } = IdParams.parse(request.params);
      const input = CopyScenarioSchema.parse(request.body);
      return res.code(201).send(reply(await service.copyScenario(getActor(request), id, input)));
    }),
  );

  // The routes only the attribute model has (attributes, the main items file).
  for (const route of attributeRoutes.filter((candidate) => !candidate.shared)) {
    app.route({ method: route.method, url: route.url, handler: route.handler });
  }
};
