import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

// Silences request logs. Hoisted so it is set before ./lambda builds its module-level app.
vi.hoisted(() => {
  process.env['LOG_LEVEL'] = 'silent';
});

import { RESUMING_HEADER, resetColdStartForTests } from './telemetry/emf_metrics';
import { memoryStores } from './document_test_support';
import { buildLambdaApp, createHandler, handler, ORIGIN_VERIFY_HEADER } from './lambda';

function httpEvent(
  path: string,
  overrides: Partial<APIGatewayProxyEventV2> = {},
  headers: Record<string, string> = {},
): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: 'ANY /api/{proxy+}',
    rawPath: path,
    rawQueryString: '',
    headers: { host: 'abc123.execute-api.us-west-2.amazonaws.com', ...headers },
    requestContext: {
      accountId: '123456789012',
      apiId: 'abc123',
      domainName: 'abc123.execute-api.us-west-2.amazonaws.com',
      domainPrefix: 'abc123',
      http: {
        method: 'GET',
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '203.0.113.10',
        userAgent: 'vitest',
      },
      requestId: 'request-id',
      routeKey: 'ANY /api/{proxy+}',
      stage: '$default',
      time: '01/Dec/2026:00:00:00 +0000',
      timeEpoch: 1_796_083_200_000,
    },
    isBase64Encoded: false,
    ...overrides,
  };
}

const context = { callbackWaitsForEmptyEventLoop: true } as Context;

async function invoke(
  lambdaHandler: ReturnType<typeof createHandler>,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  return (await lambdaHandler(event, context)) as APIGatewayProxyStructuredResultV2;
}

describe('api Lambda handler', () => {
  it('serves GET /api/health from an API Gateway v2 event', async () => {
    const result = await invoke(handler, httpEvent('/api/health'));
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body ?? '')).toEqual({ status: 'ok' });
    expect(result.headers?.['content-type']).toContain('application/json');
  });

  it('answers unknown routes with 404', async () => {
    const result = await invoke(handler, httpEvent('/api/does-not-exist'));
    expect(result.statusCode).toBe(404);
  });

  it('does not wait for the empty event loop, so open pool connections cannot delay a response', async () => {
    const app = buildLambdaApp(undefined);
    const lambdaHandler = createHandler(app);
    const lambdaContext = { callbackWaitsForEmptyEventLoop: true } as Context;
    await lambdaHandler(httpEvent('/api/health'), lambdaContext);
    expect(lambdaContext.callbackWaitsForEmptyEventLoop).toBe(false);
    await app.close();
  });
});

describe('origin-verify check (tech spec §15.4)', () => {
  const secret = 'origin-secret-value';

  it('rejects requests without the header with 403', async () => {
    const result = await invoke(createHandler(buildLambdaApp(secret)), httpEvent('/api/health'));
    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body ?? '')).toEqual({ error: 'forbidden' });
  });

  it('rejects a wrong secret, including one of a different length', async () => {
    const lambdaHandler = createHandler(buildLambdaApp(secret));
    for (const wrong of ['origin-secret-valuX', 'short', secret + '-extra']) {
      const result = await invoke(
        lambdaHandler,
        httpEvent('/api/health', {}, { [ORIGIN_VERIFY_HEADER]: wrong }),
      );
      expect(result.statusCode).toBe(403);
    }
  });

  it('serves requests that carry the matching secret', async () => {
    const result = await invoke(
      createHandler(buildLambdaApp(secret)),
      httpEvent('/api/health', {}, { [ORIGIN_VERIFY_HEADER]: secret }),
    );
    expect(result.statusCode).toBe(200);
  });

  it('skips the check when no secret is configured, for local development', async () => {
    for (const unset of [undefined, '']) {
      const result = await invoke(createHandler(buildLambdaApp(unset)), httpEvent('/api/health'));
      expect(result.statusCode).toBe(200);
    }
  });
});

describe('request metrics (tech spec §15.10)', () => {
  it('records a warm request duration through the EMF log', async () => {
    const lines: string[] = [];
    const app = buildLambdaApp(undefined, (line) => void lines.push(line));
    const result = await invoke(createHandler(app), httpEvent('/api/health'));
    expect(result.statusCode).toBe(200);
    const record = JSON.parse(
      lines.find((line) => line.includes('RequestDuration')) ?? '{}',
    ) as Record<string, unknown>;
    expect(record['Resuming']).toBe('false');
    expect(typeof record['RequestDuration']).toBe('number');
    await app.close();
  });

  it('marks responses that carry the resuming header so the latency alarm ignores them', async () => {
    const lines: string[] = [];
    const app = buildLambdaApp(undefined, (line) => void lines.push(line));
    app.get('/api/resuming', async (_request, reply) => {
      reply.header(RESUMING_HEADER, '1');
      return reply.code(503).send({ status: 'resuming' });
    });
    await invoke(createHandler(app), httpEvent('/api/resuming'));
    const record = JSON.parse(
      lines.find((line) => line.includes('RequestDuration')) ?? '{}',
    ) as Record<string, unknown>;
    expect(record['Resuming']).toBe('true');
    await app.close();
  });

  it('reports a cold start only on the first invocation of the instance', async () => {
    resetColdStartForTests();
    const written: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const app = buildLambdaApp(undefined, () => undefined);
      const lambdaHandler = createHandler(app);
      await invoke(lambdaHandler, httpEvent('/api/health'));
      await invoke(lambdaHandler, httpEvent('/api/health'));
      await app.close();
    } finally {
      process.stdout.write = original;
    }
    expect(written.filter((line) => line.includes('"ColdStart"'))).toHaveLength(1);
  });
});

describe('admin import endpoints in the api Lambda', () => {
  const body = JSON.stringify({
    type: 'intersections',
    cubeCode: 'DEMAND',
    fileName: 'i.csv',
    sizeBytes: 1,
  });

  it('are not registered without an imports bucket', async () => {
    const previous = process.env['IMPORTS_BUCKET'];
    delete process.env['IMPORTS_BUCKET'];
    try {
      const app = buildLambdaApp(undefined, () => undefined);
      const response = await app.inject({
        method: 'POST',
        url: '/api/admin/imports',
        payload: body,
      });
      expect(response.statusCode).toBe(404);
      await app.close();
    } finally {
      if (previous !== undefined) process.env['IMPORTS_BUCKET'] = previous;
    }
  });

  it('need a signed-in admin', async () => {
    const previous = process.env['IMPORTS_BUCKET'];
    process.env['IMPORTS_BUCKET'] = 'imports-bucket';
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const origin = 'https://demandpro.example.dev';
    const plannerCookie = `${SESSION_COOKIE}=${signSessionToken(privatePem, {
      email: 'planner@example.test',
      role: 'planner',
    })}`;
    try {
      const app = buildLambdaApp(
        undefined,
        () => undefined,
        {
          mode: 'session',
          publicKeyPem: publicPem,
          appOrigin: origin,
        },
        await memoryStores(),
      );
      for (const [method, url] of [
        ['POST', '/api/admin/imports'],
        ['GET', '/api/admin/imports/3f2b8c1e-9d4a-4b6e-8a1f-0c7d5e2a9b13'],
      ] as const) {
        const request = (cookie?: string) =>
          app.inject({
            method,
            url,
            headers: {
              'content-type': 'application/json',
              [CSRF_HEADER]: '1',
              origin,
              ...(cookie === undefined ? {} : { cookie }),
            },
            ...(method === 'POST' ? { payload: body } : {}),
          });
        const anonymous = await request();
        expect(anonymous.statusCode).toBe(401);
        expect(anonymous.json<{ error: { code: string } }>().error.code).toBe('unauthenticated');
        const planner = await request(plannerCookie);
        expect(planner.statusCode).toBe(403);
        expect(planner.json<{ error: { code: string } }>().error.code).toBe('forbidden');
      }
      await app.close();
    } finally {
      if (previous === undefined) {
        delete process.env['IMPORTS_BUCKET'];
      } else {
        process.env['IMPORTS_BUCKET'] = previous;
      }
    }
  });
});
