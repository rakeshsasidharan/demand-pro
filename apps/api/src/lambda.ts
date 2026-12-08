import awsLambdaFastify from '@fastify/aws-lambda';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp, type AppDependencies } from './app';
import { createIamPool, readIamDatabaseConfig } from './db/iam_pool';
import { ImportJobRepository } from './import_jobs/import_job_repository';
import type { Authorize } from './import_jobs/import_routes';
import { S3ImportObjectStore } from './import_jobs/s3_object_store';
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

/** The import endpoints need the imports bucket and database settings; without them they are not registered. */
function defaultDependencies(env: NodeJS.ProcessEnv = process.env): AppDependencies {
  const bucket = env['IMPORTS_BUCKET'];
  if (bucket === undefined || bucket === '') {
    return {};
  }
  let pool: pg.Pool | undefined;
  return {
    imports: {
      jobs: new ImportJobRepository(() => {
        pool ??= createIamPool(
          readIamDatabaseConfig(env),
          new URL('./rds_global_bundle.pem', import.meta.url),
        );
        return pool;
      }),
      store: new S3ImportObjectStore(bucket),
      authorize: denyUntilAuthorizationExists,
    },
  };
}

function secretsMatch(provided: string | undefined, expected: string): boolean {
  if (provided === undefined) {
    return false;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Builds the Fastify app served by Lambda. When `originVerifySecret` is set, every request
 * must carry the matching `X-Origin-Verify` header that CloudFront injects, so traffic that
 * reaches API Gateway directly is rejected (tech spec §15.4).
 */
export function buildLambdaApp(
  originVerifySecret: string | undefined,
  writeMetric?: (line: string) => void,
  dependencies: AppDependencies = defaultDependencies(),
): FastifyInstance {
  const app = buildApp({ logger: { level: process.env['LOG_LEVEL'] ?? 'info' } }, dependencies);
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
export const handler = createHandler(buildLambdaApp(process.env['ORIGIN_VERIFY_SECRET']));
