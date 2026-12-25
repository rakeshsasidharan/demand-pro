import awsLambdaFastify from '@fastify/aws-lambda';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppDependencies } from './app';
import { storesFromEnvironment } from './aws_stores';
import type { DocumentStores } from './document_app';
import { registerAuthorization, requireAdmin } from './auth/authorization';
import {
  loadSessionAuthOptions,
  registerSessionAuth,
  type SessionAuthOptions,
} from './auth/session_auth';
import { S3ImportObjectStore } from './import_jobs/s3_object_store';
import { RESUMING_HEADER, recordRequestDuration, reportColdStart } from './telemetry/emf_metrics';

export { storesFromEnvironment };

export const ORIGIN_VERIFY_HEADER = 'x-origin-verify';

function secretsMatch(provided: string | undefined, expected: string): boolean {
  if (provided === undefined) {
    return false;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The admin import endpoints need the imports bucket; without it they are not registered. Only a
 * signed-in admin may use them (#19), even in an app without the authorization hook. The jobs are
 * those of the stores.
 */
export function importsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): AppDependencies['documentImports'] {
  const bucket = env['IMPORTS_BUCKET'];
  if (bucket === undefined || bucket === '') {
    return undefined;
  }
  return {
    store: new S3ImportObjectStore(bucket),
    authorize: requireAdmin,
    resolveUser: (request) => request.user?.email ?? request.sessionUser?.email ?? null,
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
  stores?: DocumentStores,
  imports: AppDependencies['documentImports'] = importsFromEnvironment(),
): FastifyInstance {
  const app = buildApp(
    { logger: { level: process.env['LOG_LEVEL'] ?? 'info' } },
    {
      ...(stores === undefined ? {} : { stores }),
      ...(imports === undefined ? {} : { documentImports: imports }),
    },
  );
  // Request durations feed the warm p95 alarm. Responses that wait for a cube to
  // load carry RESUMING_HEADER and are recorded separately, so wake-ups never page anyone.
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
  if (sessionAuth !== undefined) {
    registerSessionAuth(app, sessionAuth);
    registerAuthorization(app);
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
export const handler = createHandler(
  buildLambdaApp(
    process.env['ORIGIN_VERIFY_SECRET'],
    undefined,
    loadSessionAuthOptions(process.env),
    storesFromEnvironment(),
  ),
);
