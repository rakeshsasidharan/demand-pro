import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { parseCookieHeader } from './cookies';
import { safeEqual } from './encoding';
import { createAuthHandlerFromEnv } from './create_auth_handler';
import type { AuthRequest } from './handler';

export const ORIGIN_VERIFY_HEADER = 'x-origin-verify';

/** Maps an API Gateway HTTP API (payload 2.0) event to an {@link AuthRequest}. */
export function toAuthRequest(event: APIGatewayProxyEventV2): AuthRequest {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(event.headers)) headers[name.toLowerCase()] = value;
  const cookies = parseCookieHeader(
    event.cookies === undefined ? headers['cookie'] : event.cookies.join('; '),
  );
  return {
    method: event.requestContext.http.method,
    path: event.rawPath,
    query: event.queryStringParameters ?? {},
    headers,
    cookies,
  };
}

/**
 * The `auth` Lambda handler. Requests that did not come through CloudFront (no matching
 * `X-Origin-Verify` header) are rejected (tech spec §15.4).
 */
export function createLambdaHandler(
  env: Readonly<Record<string, string | undefined>>,
  authHandler = createAuthHandlerFromEnv(env),
): (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2> {
  const originSecret = env['ORIGIN_VERIFY_SECRET'];
  return async (event) => {
    const request = toAuthRequest(event);
    if (originSecret !== undefined && originSecret !== '') {
      const provided = request.headers[ORIGIN_VERIFY_HEADER];
      if (provided === undefined || !safeEqual(provided, originSecret)) {
        return {
          statusCode: 403,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: { code: 'forbidden', message: 'Forbidden' } }),
        };
      }
    }
    const response = await authHandler(request);
    return {
      statusCode: response.statusCode,
      headers: response.headers,
      cookies: response.cookies,
      body: response.body,
    };
  };
}
