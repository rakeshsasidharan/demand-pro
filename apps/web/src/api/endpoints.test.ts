import { describe, expect, it } from 'vitest';
import { ApiClient } from './api_client';
import { createEndpoints } from './endpoints';
import { createFetch, json } from '../test_utils';

function endpointsFor(routes: Parameters<typeof createFetch>[0]) {
  const { fetchImpl, calls } = createFetch(routes);
  return { endpoints: createEndpoints(new ApiClient({ fetch: fetchImpl })), calls };
}

describe('environment and sign out', () => {
  it('reads the environment name from /api/health', async () => {
    const { endpoints } = endpointsFor({
      'GET /api/health': json({ status: 'ok', environment: 'dev' }),
    });
    expect(await endpoints.environment()).toBe('dev');
  });

  it('gives undefined when the backend names no environment', async () => {
    const { endpoints } = endpointsFor({ 'GET /api/health': json({ status: 'ok' }) });
    expect(await endpoints.environment()).toBeUndefined();
  });

  it('signs out with a CSRF-marked POST to /auth/logout', async () => {
    const { endpoints, calls } = endpointsFor({
      'POST /auth/logout': new Response(null, { status: 204 }),
    });
    await endpoints.signOut();
    const call = calls.find((entry) => entry.key === 'POST /auth/logout');
    expect(call?.init.headers).toMatchObject({ 'X-DemandPro-Request': '1' });
  });
});
