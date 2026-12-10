import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient, REQUEST_HEADER } from './api_client';
import { ApiError } from './api_error';
import { createFetch, errorResponse, json } from '../test_utils';

const Thing = z.object({ id: z.string() });

function client(routes: Parameters<typeof createFetch>[0], redirectToLogin = vi.fn()) {
  const { fetchImpl, calls } = createFetch(routes);
  return { api: new ApiClient({ fetch: fetchImpl, redirectToLogin }), calls, redirectToLogin };
}

describe('ApiClient requests', () => {
  it('sends GET without the CSRF header and validates the response', async () => {
    const { api, calls } = client({ 'GET /api/thing': json({ id: 'a' }) });
    await expect(api.get('/api/thing', Thing)).resolves.toEqual({ id: 'a' });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers[REQUEST_HEADER]).toBeUndefined();
    expect(headers['Accept']).toBe('application/json');
    expect(calls[0]?.init.credentials).toBe('same-origin');
  });

  it.each(['POST', 'PATCH', 'PUT', 'DELETE'])('sends X-DemandPro-Request on %s', async (method) => {
    const { api, calls } = client({ [`${method} /api/thing`]: json({ id: 'a' }) });
    await api.execute('/api/thing', { method, body: { a: 1 } });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers[REQUEST_HEADER]).toBe('1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(calls[0]?.init.body).toBe('{"a":1}');
  });

  it('posts JSON and reads a typed answer, or discards the answer', async () => {
    const { api } = client({ 'POST /api/thing': json({ id: 'b' }) });
    await expect(api.postJson('/api/thing', { x: 1 }, Thing)).resolves.toEqual({ id: 'b' });
    await expect(api.post('/api/thing')).resolves.toBeUndefined();
  });

  it('turns the error envelope into an ApiError with code, message and details', async () => {
    const { api } = client({
      'GET /api/thing': json(
        { error: { code: 'model_constraint', message: 'Blocked', details: { n: 1 } } },
        409,
      ),
    });
    const error = (await api.get('/api/thing', Thing).catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      code: 'model_constraint',
      message: 'Blocked',
      details: { n: 1 },
    });
    expect(error.isRetryable).toBe(false);
  });

  it('describes a non-JSON error page generically and marks 5xx as retryable', async () => {
    const { api } = client({
      'GET /api/thing': new Response('<html>Bad gateway</html>', { status: 502 }),
    });
    const error = (await api.get('/api/thing', Thing).catch((e: unknown) => e)) as ApiError;
    expect(error).toMatchObject({ status: 502, code: 'http_error' });
    expect(error.message).not.toContain('html');
    expect(error.isRetryable).toBe(true);
  });

  it('reports an unreachable server as a retryable network error', async () => {
    const api = new ApiClient({ fetch: () => Promise.reject(new TypeError('Failed to fetch')) });
    const error = (await api.get('/api/thing', Thing).catch((e: unknown) => e)) as ApiError;
    expect(error).toMatchObject({ status: 0, code: 'network_error' });
    expect(error.isNetworkError).toBe(true);
    expect(error.isRetryable).toBe(true);
  });

  it('lets an aborted request surface as an abort, not as a network error', async () => {
    const api = new ApiClient({
      fetch: () => Promise.reject(new DOMException('aborted', 'AbortError')),
    });
    await expect(api.get('/api/thing', Thing)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects an answer that does not match the contract, and unreadable JSON', async () => {
    const { api } = client({
      'GET /api/thing': json({ id: 5 }),
      'GET /api/bad': new Response('nope'),
    });
    const mismatch = (await api.get('/api/thing', Thing).catch((e: unknown) => e)) as ApiError;
    expect(mismatch).toMatchObject({ code: 'invalid_response' });
    const unreadable = (await api.get('/api/bad', Thing).catch((e: unknown) => e)) as ApiError;
    expect(unreadable).toMatchObject({ code: 'invalid_response' });
  });
});

describe('ApiClient 401 handling', () => {
  it('refreshes the session once, retries the request, and does not redirect', async () => {
    let attempts = 0;
    const { api, calls, redirectToLogin } = client({
      'GET /api/thing': () =>
        attempts++ === 0 ? errorResponse(401, 'unauthenticated', 'expired') : json({ id: 'ok' }),
      'POST /auth/refresh': new Response(null, { status: 204 }),
    });
    await expect(api.get('/api/thing', Thing)).resolves.toEqual({ id: 'ok' });
    expect(calls.map((call) => call.key)).toEqual([
      'GET /api/thing',
      'POST /auth/refresh',
      'GET /api/thing',
    ]);
    expect(redirectToLogin).not.toHaveBeenCalled();
    const refreshHeaders = calls[1]?.init.headers as Record<string, string>;
    expect(refreshHeaders[REQUEST_HEADER]).toBe('1');
  });

  it('makes a single refresh attempt for several concurrent 401s', async () => {
    const seen = new Set<string>();
    const { api, calls } = client({
      'GET /api/a': () =>
        seen.has('a')
          ? json({ id: 'a' })
          : (seen.add('a'), errorResponse(401, 'unauthenticated', 'x')),
      'GET /api/b': () =>
        seen.has('b')
          ? json({ id: 'b' })
          : (seen.add('b'), errorResponse(401, 'unauthenticated', 'x')),
      'GET /api/c': () =>
        seen.has('c')
          ? json({ id: 'c' })
          : (seen.add('c'), errorResponse(401, 'unauthenticated', 'x')),
      'POST /auth/refresh': new Response(null, { status: 204 }),
    });
    const results = await Promise.all([
      api.get('/api/a', Thing),
      api.get('/api/b', Thing),
      api.get('/api/c', Thing),
    ]);
    expect(results.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(calls.filter((call) => call.key === 'POST /auth/refresh')).toHaveLength(1);
  });

  it('redirects to /auth/login when the refresh is refused, and does not retry the request', async () => {
    const { api, calls, redirectToLogin } = client({
      'GET /api/thing': errorResponse(401, 'unauthenticated', 'expired'),
      'POST /auth/refresh': errorResponse(401, 'unauthenticated', 'no refresh cookie'),
    });
    const error = (await api.get('/api/thing', Thing).catch((e: unknown) => e)) as ApiError;
    expect(error).toMatchObject({ status: 401, code: 'unauthenticated' });
    expect(calls.map((call) => call.key)).toEqual(['GET /api/thing', 'POST /auth/refresh']);
    expect(redirectToLogin).toHaveBeenCalledTimes(1);
  });

  it('redirects when the request is still 401 after a successful refresh (no refresh loop)', async () => {
    const { api, calls, redirectToLogin } = client({
      'GET /api/thing': errorResponse(401, 'unauthenticated', 'still no'),
      'POST /auth/refresh': new Response(null, { status: 204 }),
    });
    await expect(api.get('/api/thing', Thing)).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(calls.filter((call) => call.key === 'POST /auth/refresh')).toHaveLength(1);
    expect(calls.filter((call) => call.key === 'GET /api/thing')).toHaveLength(2);
    expect(redirectToLogin).toHaveBeenCalledTimes(1);
  });

  it('redirects once even when several requests fail together', async () => {
    const { api, redirectToLogin } = client({
      'GET /api/a': errorResponse(401, 'unauthenticated', 'x'),
      'GET /api/b': errorResponse(401, 'unauthenticated', 'x'),
      'POST /auth/refresh': errorResponse(401, 'unauthenticated', 'x'),
    });
    await Promise.allSettled([api.get('/api/a', Thing), api.get('/api/b', Thing)]);
    expect(redirectToLogin).toHaveBeenCalledTimes(1);
  });

  it('redirects when the refresh call itself cannot reach the server', async () => {
    const calls: string[] = [];
    const redirectToLogin = vi.fn();
    const api = new ApiClient({
      redirectToLogin,
      fetch: ((input: RequestInfo | URL) => {
        calls.push(String(input));
        return String(input) === '/auth/refresh'
          ? Promise.reject(new TypeError('offline'))
          : Promise.resolve(errorResponse(401, 'unauthenticated', 'x'));
      }) as typeof fetch,
    });
    await expect(api.get('/api/thing', Thing)).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(redirectToLogin).toHaveBeenCalledTimes(1);
  });

  it('allows a later refresh after an earlier one finished', async () => {
    let hits = 0;
    const { api, calls } = client({
      'GET /api/thing': () =>
        hits++ % 2 === 0 ? errorResponse(401, 'unauthenticated', 'x') : json({ id: 'ok' }),
      'POST /auth/refresh': new Response(null, { status: 204 }),
    });
    await api.get('/api/thing', Thing);
    await api.get('/api/thing', Thing);
    expect(calls.filter((call) => call.key === 'POST /auth/refresh')).toHaveLength(2);
  });
});
