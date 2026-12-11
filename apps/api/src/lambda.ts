import awsLambdaFastify from '@fastify/aws-lambda';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from './app';
import {
  loadSessionAuthOptions,
  registerSessionAuth,
  type SessionAuthOptions,
} from './auth/session_auth';
import { createIamPool, readIamDatabaseConfig } from './db/iam_pool';
import { ImportJobRepository } from './import_jobs/import_job_repository';
import type { Authorize, ImportRoutesOptions } from './import_jobs/import_routes';
import { S3ImportObjectStore } from './import_jobs/s3_object_store';
import { createSnapshotStore, type SnapshotStore } from './snapshot';
import { RESUMING_HEADER, recordRequestDuration, reportColdStart } from './telemetry/emf_metrics';

export const ORIGIN_VERIFY_HEADER = 'x-origin-verify';

/**
 * Admin endpoints stay closed until the authorization plugin (#19) checks the signed-in
 * user's role, so deploying them earlier cannot expose them.
 */
export const denyUntilAuthorizationExists: Authorize = async (_request, reply) => {
  await reply.code(403).send({
    error: 'forbidden',
    message: 'admin endpoints are not available until admin authorization is configured',
  });
};

function secretsMatch(provided: string | undefined, expected: string): boolean {
  if (provided === undefined) {
    return false;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function createIamPoolFromEnvironment(env: NodeJS.ProcessEnv): pg.Pool {
  return createIamPool(
    readIamDatabaseConfig(env),
    new URL('./rds_global_bundle.pem', import.meta.url),
  );
}

/** The IAM-authenticated pool when the function is configured with a database; otherwise none. */
function createPoolFromEnvironment(env: NodeJS.ProcessEnv = process.env): pg.Pool | undefined {
  if (env['DB_HOST'] === undefined || env['DB_HOST'] === '') {
    return undefined;
  }
  return createIamPoolFromEnvironment(env);
}

/**
 * The admin import endpoints need the imports bucket; without it they are not registered.
 * They share the API's database pool, or open an IAM pool on first use when none was given.
 */
export function importsFromEnvironment(
  pool: pg.Pool | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ImportRoutesOptions | undefined {
  const bucket = env['IMPORTS_BUCKET'];
  if (bucket === undefined || bucket === '') {
    return undefined;
  }
  let jobsPool = pool;
  return {
    jobs: new ImportJobRepository(() => {
      jobsPool ??= createIamPoolFromEnvironment(env);
      return jobsPool;
    }),
    store: new S3ImportObjectStore(bucket),
    authorize: denyUntilAuthorizationExists,
  };
}

/**
 * Builds the Fastify app served by Lambda. When `originVerifySecret` is set, every request
 * must carry the matching `X-Origin-Verify` header that CloudFront injects, so traffic that
 * reaches API Gateway directly is rejected (tech spec §15.4).
 */
export function buildLambdaApp(
  originVerifySecret: string | undefined,
  writeMetric?: (line: string) => void,
  sessionAuth?: SessionAuthOptions,
  pool?: pg.Pool,
  imports: ImportRoutesOptions | undefined = importsFromEnvironment(pool),
  snapshotStore?: SnapshotStore,
): FastifyInstance {
  const app = buildApp(
    { logger: { level: process.env['LOG_LEVEL'] ?? 'info' } },
    {
      ...(pool === undefined
        ? {}
        : { pool, ...(snapshotStore === undefined ? {} : { snapshotStore }) }),
      ...(imports === undefined ? {} : { imports }),
    },
  );
  // Request durations feed the warm p95 alarm. Responses that wait for the database to
  // resume carry RESUMING_HEADER and are recorded separately, so wake-ups never page anyone.
  app.addHook('onResponse', async (_request, reply) => {
    recordRequestDuration(
      reply.elapsedTime,
      reply.getHeader(RESUMING_HEADER) !== undefined,
      writeMetric === undefined ? {} : { write: writeMetric },
    );
  });
  if (originVerifySecret !== undefined && originVerifySecret !== '') {
    app.addHook('onRequest', async (request, reply) => {
      const header = request.headers[ORIGIN_VERIFY_HEADER];
      if (!secretsMatch(Array.isArray(header) ? header[0] : header, originVerifySecret)) {
        return reply.code(403).send({ error: 'forbidden' });
      }
      return undefined;
    });
  }
  // Registered after the origin check so unverified traffic never reaches session parsing.
  if (sessionAuth !== undefined) registerSessionAuth(app, sessionAuth);
  return app;
}

/** Creates the Lambda handler for an app. Exposed so tests can inject their own app. */
export function createHandler(app: FastifyInstance) {
  const proxy = awsLambdaFastify(app, { callbackWaitsForEmptyEventLoop: false });
  const wrapped: typeof proxy = (...args) => {
    reportColdStart();
    return proxy(...args);
  };
  return Object.assign(wrapped, proxy);
}

/** Entry point of the `api` Lambda behind API Gateway HTTP API (payload format 2.0). */
const lambdaPool = createPoolFromEnvironment();
export const handler = createHandler(
  buildLambdaApp(
    process.env['ORIGIN_VERIFY_SECRET'],
    undefined,
    loadSessionAuthOptions(process.env),
    lambdaPool,
    undefined,
    lambdaPool === undefined ? undefined : createSnapshotStore(),
  ),
);
