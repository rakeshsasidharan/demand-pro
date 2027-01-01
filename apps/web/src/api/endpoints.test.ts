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

describe('holds, history and override reasons', () => {
  const reason = { id: '4', code: 'PROMO', name: 'Promotion', active: true, sortOrder: 1 };

  it('posts a hold request to /api/holds and validates the answer', async () => {
    const result = { versions: { model: 1, scenario: 4 }, results: [{ index: 0, leafCount: 3 }] };
    const { endpoints, calls } = endpointsFor({ 'POST /api/holds': json(result) });
    const request = {
      scenarioId: 's1',
      worksheetId: 'w1',
      cells: [{ path: [{ attributeId: 'a', valueId: 'b' }], measureId: 'x', periodId: 'p' }],
      held: true,
    };
    expect(await endpoints.attribute.setHeld(request)).toEqual(result);
    const call = calls.find((entry) => entry.key === 'POST /api/holds');
    expect(JSON.parse(String(call?.init.body))).toEqual(request);
  });

  it('asks for history with the path as JSON and the cursor of the page before', async () => {
    const page = { entries: [], next: 'c2' };
    const path = [{ attributeId: 'a', valueId: 'b' }];
    const query = `scenarioId=s1&measureId=m1&periodId=p1&path=${encodeURIComponent(
      JSON.stringify(path),
    ).replace(/%20/g, '+')}`;
    const { endpoints, calls } = endpointsFor({
      [`GET /api/cells/history?${query}`]: json(page),
      [`GET /api/cells/history?${query}&limit=20&cursor=c1`]: json({ entries: [] }),
    });
    const base = { scenarioId: 's1', measureId: 'm1', periodId: 'p1', path };
    expect(await endpoints.attribute.history(base)).toEqual(page);
    expect(await endpoints.attribute.history({ ...base, limit: 20, cursor: 'c1' })).toEqual({
      entries: [],
    });
    expect(calls).toHaveLength(2);
  });

  it('lists the active reasons and, for admins, every reason', async () => {
    const { endpoints } = endpointsFor({
      'GET /api/override-reasons': json({ reasons: [reason] }),
      'GET /api/admin/override-reasons': json({ reasons: [reason, { ...reason, id: '5' }] }),
    });
    expect(await endpoints.overrideReasons()).toEqual([reason]);
    expect(await endpoints.admin.overrideReasons()).toHaveLength(2);
  });

  it('creates and updates a reason code', async () => {
    const { endpoints, calls } = endpointsFor({
      'POST /api/admin/override-reasons': json({ data: reason }, 201),
      'PATCH /api/admin/override-reasons/4': json({ data: { ...reason, active: false } }),
    });
    await endpoints.admin.createOverrideReason({ code: 'PROMO', name: 'Promotion' });
    const updated = await endpoints.admin.updateOverrideReason('4', { active: false });
    expect(updated.data.active).toBe(false);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ code: 'PROMO', name: 'Promotion' });
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ active: false });
  });
});
