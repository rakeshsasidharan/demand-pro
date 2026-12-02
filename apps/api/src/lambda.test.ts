import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';

// Silences request logs. Hoisted so it is set before ./lambda builds its module-level app.
vi.hoisted(() => {
  process.env['LOG_LEVEL'] = 'silent';
});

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
