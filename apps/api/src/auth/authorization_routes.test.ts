import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import { generateKeyPairSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { memoryStores } from '../document_test_support';
import type { DocumentStores } from '../document_app';
import { registerAuthorization } from './authorization';
import { registerSessionAuth } from './session_auth';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ORIGIN = 'https://demandpro.example.dev';
const NO_SUCH_ID = '999999999';

interface AdminRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
}

/** Fills a route pattern's parameters (`:id`, `:id(\\d+)`) with an id that does not exist. */
function concreteUrl(pattern: string): string {
  return pattern
    .replace(/::/g, '@@COLON@@')
    .replace(/:\w+(\([^)]*\))?/g, NO_SUCH_ID)
    .replace(/@@COLON@@/g, ':');
}

describe('admin authorization on the real API', () => {
  let stores: DocumentStores & Awaited<ReturnType<typeof memoryStores>>;
  let app: FastifyInstance;
  const adminRoutes: AdminRoute[] = [];

  const headers = (role?: 'planner' | 'admin') => ({
    ...(role === undefined
      ? {}
      : {
          cookie: `${SESSION_COOKIE}=${signSessionToken(privatePem, { email: `${role}@example.test`, role })}`,
        }),
    [CSRF_HEADER]: '1',
    origin: ORIGIN,
  });

  beforeAll(async () => {
    stores = await memoryStores();
    app = buildApp({}, { stores });
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) {
        if (route.url.startsWith('/api/admin') && method !== 'HEAD') {
          adminRoutes.push({ method: method as AdminRoute['method'], url: route.url });
        }
      }
    });
    registerSessionAuth(app, { mode: 'session', publicKeyPem: publicPem, appOrigin: ORIGIN });
    registerAuthorization(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const send = (route: AdminRoute, role?: 'planner' | 'admin') =>
    app.inject({
      method: route.method,
      url: concreteUrl(route.url),
      headers: headers(role),
      ...(route.method === 'GET' ? {} : { payload: {} }),
    });

  it('registers the model administration routes of tech spec §8.1', () => {
    expect(adminRoutes.length).toBeGreaterThanOrEqual(20);
    expect(adminRoutes).toContainEqual({ method: 'POST', url: '/api/admin/dimensions' });
    expect(adminRoutes).toContainEqual({ method: 'PUT', url: '/api/admin/time-configuration' });
  });

  it('answers 403 to a planner on every admin route, and runs nothing', async () => {
    for (const route of adminRoutes) {
      const response = await send(route, 'planner');
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'forbidden' } });
    }
    // A valid create request from a planner is refused too, and nothing is written.
    const headBefore = (await stores.log.modelHead()).version;
    const attempt = await app.inject({
      method: 'POST',
      url: '/api/admin/dimensions',
      headers: headers('planner'),
      payload: { code: 'PLANNER_TRY', name: 'Planner try', levels: ['Group', 'Item'] },
    });
    expect(attempt.statusCode).toBe(403);
    expect((await stores.log.modelHead()).version).toBe(headBefore);
  });

  it('answers 401 to a request without a session on every admin route', async () => {
    for (const route of adminRoutes) {
      const response = await send(route);
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(401);
    }
  });

  it('lets an admin reach every admin route', async () => {
    for (const route of adminRoutes) {
      const response = await send(route, 'admin');
      // The empty body or the made-up id is refused by the route itself (400, 404 or 409), which
      // proves the request got past the authorization.
      expect(response.statusCode, `${route.method} ${route.url}`).not.toBe(401);
      expect(response.statusCode, `${route.method} ${route.url}`).not.toBe(403);
      expect(response.statusCode, `${route.method} ${route.url}`).toBeLessThan(500);
    }
  });

  it('lets an admin create a dimension and records the admin as the actor', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/dimensions',
      headers: headers('admin'),
      payload: { code: 'AUTHZ_CHANNEL', name: 'Channel', levels: ['Group', 'Channel'] },
    });
    expect(response.statusCode).toBe(201);
    expect((await stores.log.modelHead()).change?.user).toBe('admin@example.test');
  });

  it('lets a planner use the non-admin routes', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/model',
      headers: headers('planner'),
    });
    expect(response.statusCode).toBe(200);
    const unauthenticated = await app.inject({ method: 'GET', url: '/api/model' });
    expect(unauthenticated.statusCode).toBe(401);
  });
});
