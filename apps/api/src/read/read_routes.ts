import type { AggregatorRegistry } from '@demandpro/aggregation';
import {
  DbIdSchema,
  VersionsQuerySchema,
  createErrorEnvelope,
  validationErrorEnvelope,
} from '@demandpro/domain';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ModelError } from '../model/errors';
import type { AttributeModelChangeService } from '../model_document/attribute_change_service';
import { serveAttributeMembers } from '../model_document/attribute_admin_routes';
import {
  isAttributeDocument,
  type AttributeModelDocument,
} from '../model_document/attribute_document';
import { AttributeReadService } from '../model_document/attribute_read_service';
import { RESUMING_HEADER } from '../telemetry/emf_metrics';
import type { HealthProbe } from './health';
import type { ReadModelService } from './read_service';

export interface ReadRoutesOptions {
  service: ReadModelService;
  health: HealthProbe;
  /** Reported by `/health` so the app can badge non-production environments. Defaults to `DEMANDPRO_ENVIRONMENT`. */
  environment?: string | undefined;
  /** The code-registered custom aggregators `GET /aggregators` lists. Defaults to none. */
  aggregators?: AggregatorRegistry | undefined;
  /** Runs before every read route except /health; the authentication of #39 plugs in here. */
  preHandler?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /**
   * The attribute model (tech spec §4.6): with it, `GET /model`, `GET /dimensions/:id/members`,
   * `GET /cubes/:id/intersections` and the worksheet routes answer the attribute payloads of
   * §8.1 and §8.2 when the head is in the attribute format.
   */
  attributeModel?: Pick<AttributeModelChangeService, 'current' | 'documents'>;
}

const IdParams = z.strictObject({ id: DbIdSchema });

/** The strong ETag of a resource at a model version. */
export function etagFor(resource: string, modelVersion: number): string {
  return `"m${modelVersion}-${resource}"`;
}

/** True when an `If-None-Match` header lists `etag` (or `*`). Weak validators compare equal. */
export function matchesEtag(header: string | undefined, etag: string): boolean {
  if (header === undefined) {
    return false;
  }
  return header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === '*' || candidate === etag);
}

/**
 * The read endpoints of tech spec §8.1 under the registered prefix (`/api`). Metadata responses
 * carry an ETag keyed by `model_version`; a matching `If-None-Match` is answered with 304
 * without reading the model. Responses are compressed by the app's compression plugin.
 */
export const readRoutes: FastifyPluginAsync<ReadRoutesOptions> = async (
  app: FastifyInstance,
  options: ReadRoutesOptions,
) => {
  const { service, health } = options;
  const environment = options.environment ?? process.env['DEMANDPRO_ENVIRONMENT'];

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
    request.log.error({ err: error }, 'read request failed');
    return reply.code(500).send(createErrorEnvelope('internal_error', 'Internal server error'));
  });

  app.get('/health', async (_request, reply) => {
    const status = await health.check();
    if (status === 'ok') {
      return environment === undefined || environment === '' ? { status } : { status, environment };
    }
    // Wake-ups are recorded separately from warm requests so they never trip the p95 alarm.
    return reply.code(503).header(RESUMING_HEADER, '1').header('retry-after', '2').send({ status });
  });

  app.register(async (scoped) => {
    if (options.preHandler !== undefined) {
      scoped.addHook('preHandler', options.preHandler);
    }

    /**
     * Answers 304 from the version alone and resolves to `undefined`, else reads the resource,
     * sets its ETag and resolves to the body for the route to send.
     */
    async function serve<T extends { modelVersion: number }>(
      request: FastifyRequest,
      reply: FastifyReply,
      resource: string,
      read: (atVersion: number) => Promise<T>,
    ): Promise<T | undefined> {
      // Revalidate on every use; the ETag makes that cheap.
      reply.header('cache-control', 'private, no-cache');
      const version = await service.currentModelVersion();
      const current = etagFor(resource, version);
      if (matchesEtag(request.headers['if-none-match'], current)) {
        await reply.code(304).header('etag', current).send();
        return undefined;
      }
      const body = await read(version);
      // The body's own version names the ETag: it is what the response actually contains.
      reply.header('etag', etagFor(resource, body.modelVersion));
      return body;
    }

    /** Sends a read body, or hands back the reply that already answered 304. */
    function answer<T>(reply: FastifyReply, body: T | undefined): T | FastifyReply {
      return body === undefined ? reply : body;
    }

    const { attributeModel } = options;
    const attributeReads = new AttributeReadService();

    /** The head document when it is in the attribute format, else undefined (one head read). */
    async function attributeHead(): Promise<AttributeModelDocument | undefined> {
      if (attributeModel === undefined) {
        return undefined;
      }
      const head = await attributeModel.documents.current();
      return head !== undefined && isAttributeDocument(head.document) ? head.document : undefined;
    }

    /**
     * `serve` on the attribute model: the head was read already, so 304 is answered from the
     * document's version, else the resource is built from that document.
     */
    async function serveAttribute<T>(
      request: FastifyRequest,
      reply: FastifyReply,
      resource: string,
      document: AttributeModelDocument,
      read: (head: AttributeModelDocument) => T,
    ): Promise<T | FastifyReply> {
      reply.header('cache-control', 'private, no-cache');
      const etag = etagFor(resource, document.modelVersion);
      if (matchesEtag(request.headers['if-none-match'], etag)) {
        return reply.code(304).header('etag', etag).send();
      }
      const body = read(document);
      reply.header('etag', etag);
      return body;
    }

    scoped.get('/model', async (request, reply) => {
      const attribute = await attributeHead();
      if (attribute !== undefined) {
        return serveAttribute(request, reply, 'model', attribute, (head) =>
          attributeReads.getModel(head),
        );
      }
      return answer(reply, await serve(request, reply, 'model', (at) => service.getModel(at)));
    });

    // Registered in code, not in the model, so the model version cannot version this response.
    scoped.get('/aggregators', (_request, reply) => {
      reply.header('cache-control', 'private, no-cache');
      const registry = options.aggregators;
      if (registry === undefined) {
        return { aggregators: [] };
      }
      return {
        aggregators: registry.customKeys().map((key) => {
          const { ordered, homogeneous } = registry.get('custom', key);
          return { key, ordered, homogeneous };
        }),
      };
    });

    scoped.get('/dimensions/:id/members', async (request, reply) => {
      if (attributeModel !== undefined && (await attributeModel.documents.isAttributeHead())) {
        return serveAttributeMembers(attributeModel, request, reply);
      }
      const { id } = IdParams.parse(request.params);
      return answer(
        reply,
        await serve(request, reply, `dimension-${id}`, (at) => service.getMembers(id, at)),
      );
    });

    scoped.get('/cubes/:id/intersections', async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      const attribute = await attributeHead();
      if (attribute !== undefined) {
        return serveAttribute(request, reply, `cube-${id}`, attribute, (head) =>
          attributeReads.getIntersections(head, id),
        );
      }
      return answer(
        reply,
        await serve(request, reply, `cube-${id}`, (at) => service.getIntersections(id, at)),
      );
    });

    // The bodies are the plain definitions; the model version travels in the ETag.
    scoped.get('/worksheets', async (request, reply) => {
      const attribute = await attributeHead();
      if (attribute !== undefined) {
        return serveAttribute(request, reply, 'worksheets', attribute, (head) =>
          attributeReads.listWorksheets(head),
        );
      }
      const result = await serve(request, reply, 'worksheets', (at) => service.listWorksheets(at));
      return answer(reply, result?.worksheets);
    });

    scoped.get('/worksheets/:id', async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      const attribute = await attributeHead();
      if (attribute !== undefined) {
        return serveAttribute(request, reply, `worksheet-${id}`, attribute, (head) =>
          attributeReads.getWorksheet(head, id),
        );
      }
      const result = await serve(request, reply, `worksheet-${id}`, (at) =>
        service.getWorksheet(id, at),
      );
      return answer(reply, result?.worksheet);
    });

    // Staleness checks must see the latest versions, so this response is never cached.
    scoped.get('/versions', async (request, reply) => {
      const { scenarioId } = VersionsQuerySchema.parse(request.query);
      reply.header('cache-control', 'no-store');
      return service.getVersions(scenarioId);
    });
  });
};
