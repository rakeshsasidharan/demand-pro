import {
  AnyModelResponseSchema,
  AttributeIntersectionsResponseSchema,
  AttributeMembersPayloadSchema,
  AttributeWorksheetSchema,
  MembersResponseSchema,
  isAttributeModelResponse,
} from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { ADMIN, PLANNER } from '../../src/test_fixtures';
import { FAKE_ENVIRONMENT, respond, type Scenario } from './fake_backend';

const get = (pathname: string, scenario: Scenario) =>
  respond({ method: 'GET', pathname }, scenario);

describe('fake backend', () => {
  it('reports a healthy dev environment', () => {
    expect(get('/api/health', { kind: 'planner' })).toEqual({
      kind: 'json',
      status: 200,
      body: { status: 'ok', environment: FAKE_ENVIRONMENT },
    });
  });

  it('answers /api/me with the admin or the planner', () => {
    expect(get('/api/me', { kind: 'admin' })).toMatchObject({ status: 200, body: ADMIN });
    expect(get('/api/me', { kind: 'planner' })).toMatchObject({ status: 200, body: PLANNER });
  });

  it('answers 401 to everything but the health check when signed out', () => {
    expect(get('/api/me', { kind: 'signed_out' })).toMatchObject({ status: 401 });
    expect(get('/api/worksheets', { kind: 'signed_out' })).toMatchObject({ status: 401 });
    expect(get('/api/health', { kind: 'signed_out' })).toMatchObject({ status: 200 });
  });

  it('refuses every request when the backend is down', () => {
    expect(get('/api/health', { kind: 'backend_down' })).toEqual({ kind: 'abort' });
    expect(get('/api/me', { kind: 'backend_down' })).toEqual({ kind: 'abort' });
  });

  it('lists the worksheets and serves each one by id', () => {
    const list = get('/api/worksheets', { kind: 'admin' });
    expect(list).toMatchObject({ status: 200 });
    expect((list as { body: unknown[] }).body).toHaveLength(2);
    expect(get('/api/worksheets/7', { kind: 'admin' })).toMatchObject({
      body: { name: 'Demand review' },
    });
    expect(get('/api/worksheets/8', { kind: 'admin' })).toMatchObject({
      body: { name: 'Weekly supply plan' },
    });
  });

  it('answers 501 for an endpoint it does not fake, so a test cannot pass by accident', () => {
    expect(get('/api/admin/cubes', { kind: 'admin' })).toMatchObject({
      status: 501,
      body: { error: { code: 'not_faked' } },
    });
    expect(
      respond({ method: 'POST', pathname: '/api/worksheets' }, { kind: 'admin' }),
    ).toMatchObject({ status: 501 });
  });

  it('answers the large worksheet: its definition, model, members, intersections and cells', () => {
    expect(get('/api/worksheets/30', { kind: 'admin' })).toMatchObject({
      body: { name: 'Large plan' },
    });
    expect(get('/api/model', { kind: 'admin' })).toMatchObject({ status: 200 });
    const members = get('/api/dimensions/product/members', { kind: 'admin' }) as {
      body: { ids: string[]; attributes: Array<{ values: { ids: string[] } }> };
    };
    expect(members.body.ids).toHaveLength(2000);
    expect(members.body.attributes[0]?.values.ids).toHaveLength(50);
    expect(get('/api/dimensions/time/members', { kind: 'admin' })).toMatchObject({
      body: { members: { ids: expect.arrayContaining(['y-2024', 'q-2027-4']) } },
    });
    expect(get('/api/dimensions/nope/members', { kind: 'admin' })).toMatchObject({ status: 501 });
    expect(get('/api/cubes/demand/intersections', { kind: 'admin' })).toMatchObject({
      body: { intersections: { count: 2000 } },
    });
    const cells = respond(
      { method: 'POST', pathname: '/api/cells/query' },
      { kind: 'admin' },
      {
        rows: [
          {
            path: [
              { attributeId: 'a-category', valueId: 'c1' },
              { attributeId: 'a-item', valueId: 'p-c1-i1' },
            ],
          },
        ],
        measureIds: ['units', 'price'],
        periodIds: ['q-2026-1', 'q-2027-1'],
      },
    ) as { body: { values: Array<Array<Array<number | null>>> } };
    expect(cells.body.values[0]?.[0]?.every((value) => value !== null)).toBe(true);
    // The price has no value in 2027, so the grid shows the null display.
    expect(cells.body.values[0]?.[1]?.[1]).toBeNull();
    expect(get('/api/versions', { kind: 'admin' })).toMatchObject({ body: { model: 1 } });
  });

  it('answers the worksheets grouped by attributes of two and three dimensions', () => {
    expect(get('/api/worksheets/31', { kind: 'admin' })).toMatchObject({
      body: { rows: [{ attributeId: 'a-category' }, { attributeId: 'a-region' }] },
    });
    expect(get('/api/worksheets/32', { kind: 'admin' })).toMatchObject({
      body: { rows: [{}, {}, { attributeId: 'a-channel' }] },
    });
    for (const dimension of ['location', 'channel']) {
      expect(get(`/api/dimensions/${dimension}/members`, { kind: 'admin' })).toMatchObject({
        status: 200,
        body: { dimensionId: dimension },
      });
    }
    expect(get('/api/cubes/regional/intersections', { kind: 'admin' })).toMatchObject({
      body: { dimensionIds: ['product', 'location', 'channel'], intersections: { count: 640 } },
    });
  });

  it('answers the worksheet page in the attribute format of the API, as the app parses it', () => {
    const body = (pathname: string) => (get(pathname, { kind: 'admin' }) as { body: unknown }).body;
    const model = AnyModelResponseSchema.parse(body('/api/model'));
    expect(isAttributeModelResponse(model)).toBe(true);
    for (const id of ['30', '31', '32']) {
      expect(AttributeWorksheetSchema.safeParse(body(`/api/worksheets/${id}`)).success).toBe(true);
    }
    for (const dimension of ['product', 'location', 'channel']) {
      expect(
        AttributeMembersPayloadSchema.safeParse(body(`/api/dimensions/${dimension}/members`))
          .success,
      ).toBe(true);
    }
    expect(MembersResponseSchema.safeParse(body('/api/dimensions/time/members')).success).toBe(
      true,
    );
    for (const cube of ['demand', 'regional']) {
      expect(
        AttributeIntersectionsResponseSchema.safeParse(body(`/api/cubes/${cube}/intersections`))
          .success,
      ).toBe(true);
    }
  });

  it('accepts a sign out', () => {
    expect(respond({ method: 'POST', pathname: '/auth/logout' }, { kind: 'admin' })).toMatchObject({
      status: 200,
    });
  });
});
