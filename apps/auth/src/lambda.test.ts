import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { createLambdaHandler, toAuthRequest } from './lambda';
import type { AuthRequest, AuthResponse } from './handler';

function event(overrides: Partial<APIGatewayProxyEventV2> = {}): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: 'ANY /auth/{proxy+}',
    rawPath: '/auth/login',
    rawQueryString: '',
    headers: { 'X-Origin-Verify': 'secret', Origin: 'https://x.dev' },
    requestContext: { http: { method: 'GET' } },
    isBase64Encoded: false,
    ...overrides,
  } as APIGatewayProxyEventV2;
}

const ok: AuthResponse = {
  statusCode: 302,
  headers: { location: '/' },
  cookies: ['a=b'],
  body: '',
};

describe('toAuthRequest', () => {
  it('lower-cases headers and reads cookies, query and method', () => {
    const request = toAuthRequest(
      event({
        cookies: ['__Host-dp_session=abc', 'other=1'],
        queryStringParameters: { code: 'c' },
        rawPath: '/auth/callback',
        requestContext: { http: { method: 'POST' } } as APIGatewayProxyEventV2['requestContext'],
      }),
    );
    expect(request).toMatchObject({
      method: 'POST',
      path: '/auth/callback',
      query: { code: 'c' },
      cookies: { '__Host-dp_session': 'abc', other: '1' },
    });
    expect(request.headers['origin']).toBe('https://x.dev');
  });

  it('falls back to the Cookie header and an empty query', () => {
    const request = toAuthRequest(event({ headers: { Cookie: 'a=1' } }));
    expect(request.cookies).toEqual({ a: '1' });
    expect(request.query).toEqual({});
  });
});

describe('createLambdaHandler', () => {
  it('passes requests with the origin-verify secret to the auth handler', async () => {
    const authHandler = vi.fn<(request: AuthRequest) => Promise<AuthResponse>>(() =>
      Promise.resolve(ok),
    );
    const handler = createLambdaHandler({ ORIGIN_VERIFY_SECRET: 'secret' }, authHandler);
    expect(await handler(event())).toEqual(ok);
    expect(authHandler).toHaveBeenCalledOnce();
  });

  it('rejects requests that did not come through CloudFront', async () => {
    const authHandler = vi.fn<(request: AuthRequest) => Promise<AuthResponse>>(() =>
      Promise.resolve(ok),
    );
    const handler = createLambdaHandler({ ORIGIN_VERIFY_SECRET: 'secret' }, authHandler);
    expect((await handler(event({ headers: {} }))).statusCode).toBe(403);
    expect((await handler(event({ headers: { 'x-origin-verify': 'wrong' } }))).statusCode).toBe(
      403,
    );
    expect(authHandler).not.toHaveBeenCalled();
  });
});
