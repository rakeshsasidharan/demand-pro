import awsLambdaFastify from '@fastify/aws-lambda';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app';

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
 * Builds the Fastify app served by Lambda. When `originVerifySecret` is set, every request
 * must carry the matching `X-Origin-Verify` header that CloudFront injects, so traffic that
 * reaches API Gateway directly is rejected (tech spec §15.4).
 */
export function buildLambdaApp(originVerifySecret: string | undefined): FastifyInstance {
  const app = buildApp({ logger: { level: process.env['LOG_LEVEL'] ?? 'info' } });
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
  return awsLambdaFastify(app, { callbackWaitsForEmptyEventLoop: false });
}

/** Entry point of the `api` Lambda behind API Gateway HTTP API (payload format 2.0). */
export const handler = createHandler(buildLambdaApp(process.env['ORIGIN_VERIFY_SECRET']));
