import awsLambdaFastify from '@fastify/aws-lambda';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from './app';
import { registerAuthorization } from './auth/authorization';
import {
  loadSessionAuthOptions,
  registerSessionAuth,
  type SessionAuthOptions,
} from './auth/session_auth';
import { createIamPool, readIamDatabaseConfig } from './db/iam_pool';
import { RESUMING_HEADER, recordRequestDuration, reportColdStart } from './telemetry/emf_metrics';

export const ORIGIN_VERIFY_HEADER = 'x-origin-verify';

function secretsMatch(provided: string | undefined, expected: string): boolean {
  if (provided === undefined) {
    return false;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The IAM-authenticated pool when the function is configured with a database; otherwise none. */
function createPoolFromEnvironment(env: NodeJS.ProcessEnv = process.env): pg.Pool | undefined {
  if (env['DB_HOST'] === undefined || env['DB_HOST'] === '') {
    return undefined;
  }
  return createIamPool(
    readIamDatabaseConfig(env),
    new URL('./rds_global_bundle.pem', import.meta.url),
  );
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
): FastifyInstance {
  const app = buildApp(
    { logger: { level: process.env['LOG_LEVEL'] ?? 'info' } },
    pool === undefined ? {} : { pool },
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
    createPoolFromEnvironment(),
  ),
);
