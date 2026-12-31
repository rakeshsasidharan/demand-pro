import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { LAMBDA_MAX_BYTES, type ImportType } from '../import';
import type { ImportJob, ImportJobParams, ImportJobs } from './import_job';
import {
  importObjectKey,
  LocalDiskObjectStore,
  MAX_UPLOAD_BYTES,
  UploadTooLargeError,
  type ImportObjectStore,
} from './object_store';

/** What local mode needs of a runner: start the job the uploaded file belongs to. */
export interface ImportJobStarter {
  run(jobId: string): Promise<unknown>;
}

export const IMPORT_TYPES: readonly ImportType[] = [
  'members',
  'items',
  'intersections',
  'values',
  'holds',
];
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,199}\.csv$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUBE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const DIMENSION_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

export type Authorize = (request: FastifyRequest, reply: FastifyReply) => Promise<void> | void;

export interface ImportRoutesOptions {
  readonly jobs: ImportJobs;
  readonly store: ImportObjectStore;
  /** Admin check (D12, #19). The routes never run without it. */
  readonly authorize: Authorize;
  /** Who is calling, recorded on the job and on imported values. */
  readonly resolveUser?: (request: FastifyRequest) => string | null;
  /**
   * Local mode: files are PUT to the API itself, written to disk and imported by this runner,
   * using the same service as the import Lambda. Omit in AWS, where S3 starts the Lambda.
   */
  readonly local?: { readonly store: LocalDiskObjectStore; readonly runner: ImportJobStarter };
}

export interface CreateImportBody {
  readonly type?: unknown;
  readonly fileName?: unknown;
  readonly sizeBytes?: unknown;
  readonly cubeCode?: unknown;
  readonly dimensionCode?: unknown;
}

const mib = (bytes: number): number => Math.round(bytes / (1024 * 1024));

export const SPLIT_GUIDANCE =
  'split the file into several smaller files of the same type and upload them one after another';

/** What the API returns for a job. The report carries the validation issues with row numbers. */
export function describeJob(job: ImportJob): Record<string, unknown> {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    fileName: job.s3Key?.split('/').pop() ?? null,
    ...(job.params.cubeCode === undefined ? {} : { cubeCode: job.params.cubeCode }),
    ...(job.params.dimensionCode === undefined ? {} : { dimensionCode: job.params.dimensionCode }),
    report: job.report,
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}

interface Valid {
  readonly type: ImportType;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly params: ImportJobParams;
}

function validate(body: CreateImportBody | undefined): Valid | { error: string; code: number } {
  const bad = (error: string, code = 400): { error: string; code: number } => ({ error, code });
  if (body === undefined || body === null || typeof body !== 'object') {
    return bad('send a JSON body with type, fileName and sizeBytes');
  }
  if (typeof body.type !== 'string' || !IMPORT_TYPES.includes(body.type as ImportType)) {
    return bad(`type must be one of ${IMPORT_TYPES.join(', ')}`);
  }
  const type = body.type as ImportType;
  if (typeof body.fileName !== 'string' || !FILE_NAME.test(body.fileName)) {
    return bad(
      'fileName must be a .csv file name of at most 200 letters, digits, spaces, dots, dashes or underscores',
    );
  }
  if (
    typeof body.sizeBytes !== 'number' ||
    !Number.isSafeInteger(body.sizeBytes) ||
    body.sizeBytes < 1
  ) {
    return bad('sizeBytes must be the size of the file in bytes');
  }
  const limit = Math.min(MAX_UPLOAD_BYTES, LAMBDA_MAX_BYTES);
  if (body.sizeBytes > limit) {
    return bad(
      `the file is ${mib(body.sizeBytes)} MiB, over the ${mib(limit)} MiB limit for one import: ${SPLIT_GUIDANCE}`,
      413,
    );
  }
  const params: { cubeCode?: string; dimensionCode?: string } = {};
  if (type === 'items') {
    if (typeof body.dimensionCode !== 'string' || !DIMENSION_CODE.test(body.dimensionCode)) {
      return bad('items imports need the code of the dimension in dimensionCode');
    }
    params.dimensionCode = body.dimensionCode;
  } else if (type !== 'members') {
    if (typeof body.cubeCode !== 'string' || !CUBE_CODE.test(body.cubeCode)) {
      return bad(`${type} imports need the code of the cube in cubeCode`);
    }
    params.cubeCode = body.cubeCode;
  }
  return { type, fileName: body.fileName, sizeBytes: body.sizeBytes, params };
}

/**
 * `POST /api/admin/imports` and `GET /api/admin/imports/:id` (tech spec §8.1), plus the local
 * upload endpoint when `local` is set.
 */
export const importRoutes: FastifyPluginAsync<ImportRoutesOptions> = async (
  app: FastifyInstance,
  options,
) => {
  const { jobs, store, authorize, local } = options;
  // preHandler, so the check sees the session that an app-level onRequest hook verified, however
  // the hooks were registered. Uploads stream their body, so nothing large is read before it.
  app.addHook('preHandler', async (request, reply) => {
    await authorize(request, reply);
    // A refusal has already been sent; tell Fastify not to run the route.
    return reply.sent ? reply : undefined;
  });

  app.post<{ Body: CreateImportBody }>('/api/admin/imports', async (request, reply) => {
    const valid = validate(request.body);
    if ('error' in valid) {
      return reply.code(valid.code).send({ error: 'invalid_import', message: valid.error });
    }
    const id = randomUUID();
    const key = importObjectKey(id, valid.fileName);
    const job = await jobs.create({
      id,
      type: valid.type,
      s3Key: key,
      params: valid.params,
      createdBy: options.resolveUser?.(request) ?? null,
    });
    const upload = await store.presignUpload(key, valid.sizeBytes);
    return reply.code(201).send({
      importId: job.id,
      uploadUrl: upload.url,
      expiresInSeconds: upload.expiresInSeconds,
      maxBytes: Math.min(MAX_UPLOAD_BYTES, LAMBDA_MAX_BYTES),
    });
  });

  app.get<{ Params: { id: string } }>('/api/admin/imports/:id', async (request, reply) => {
    const { id } = request.params;
    const job = UUID.test(id) ? await jobs.get(id) : undefined;
    if (job === undefined) {
      return reply.code(404).send({ error: 'not_found', message: 'no such import' });
    }
    return describeJob(job);
  });

  if (local !== undefined) {
    // In its own scope, so the raw-body parser applies to this route only and the JSON
    // routes above keep Fastify's default parser.
    await app.register(async (upload) => {
      // The body is the raw CSV; it streams to disk and is never parsed by Fastify.
      upload.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
      upload.put<{ Params: { id: string } }>(
        '/api/admin/imports/:id/upload',
        { bodyLimit: MAX_UPLOAD_BYTES },
        async (request, reply) => {
          const { id } = request.params;
          const job = UUID.test(id) ? await jobs.get(id) : undefined;
          if (job?.s3Key == null) {
            return reply.code(404).send({ error: 'not_found', message: 'no such import' });
          }
          if (job.status !== 'pending') {
            return reply
              .code(409)
              .send({ error: 'already_uploaded', message: 'this import has already started' });
          }
          try {
            await local.store.write(job.s3Key, request.raw, MAX_UPLOAD_BYTES);
          } catch (error) {
            if (error instanceof UploadTooLargeError) {
              return reply.code(413).send({ error: 'too_large', message: SPLIT_GUIDANCE });
            }
            throw error;
          }
          // Like the S3 event in AWS, the finished upload starts the import in the background.
          void local.runner.run(job.id);
          return reply.code(202).send({ importId: job.id });
        },
      );
    });
  }
};
