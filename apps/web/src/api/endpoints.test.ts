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

describe('cell edits', () => {
  it('sends PATCH /api/cells with the batch and validates the answer', async () => {
    const result = {
      versions: { model: 1, scenario: 3 },
      applied: [{ index: 0, method: 'set', leafCount: 1, heldCount: 0, resultingValue: 5 }],
      rejected: [],
    };
    const { endpoints, calls } = endpointsFor({ 'PATCH /api/cells': json(result) });
    const request = {
      scenarioId: 's1',
      worksheetId: 'w1',
      edits: [
        {
          path: [{ attributeId: 'a', valueId: 'b' }],
          measureId: 'x',
          periodId: 'p',
          value: 5,
          expectedValue: 4,
        },
      ],
      dryRun: true,
    };
    expect(await endpoints.attribute.cellsEdit(request)).toEqual(result);
    const call = calls.find((entry) => entry.key === 'PATCH /api/cells');
    expect(JSON.parse(String(call?.init.body))).toEqual(request);
  });

  it('rejects an answer that does not match the contract', async () => {
    const { endpoints } = endpointsFor({ 'PATCH /api/cells': json({ applied: 'no' }) });
    await expect(
      endpoints.attribute.cellsEdit({
        scenarioId: 's1',
        worksheetId: 'w1',
        edits: [{ path: [], measureId: 'x', periodId: 'p', value: 1, expectedValue: null }],
      }),
    ).rejects.toBeDefined();
  });
});
