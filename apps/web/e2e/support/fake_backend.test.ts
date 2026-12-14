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
    expect(get('/api/model', { kind: 'admin' })).toMatchObject({
      status: 501,
      body: { error: { code: 'not_faked' } },
    });
    expect(
      respond({ method: 'POST', pathname: '/api/worksheets' }, { kind: 'admin' }),
    ).toMatchObject({ status: 501 });
  });

  it('accepts a sign out', () => {
    expect(respond({ method: 'POST', pathname: '/auth/logout' }, { kind: 'admin' })).toMatchObject({
      status: 200,
    });
  });
});
