import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ADMIN_PATH_PREFIX,
  isAdminPath,
  registerAuthorization,
  requireAdmin,
} from './authorization';
import { registerSessionAuth } from './session_auth';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ORIGIN = 'https://demandpro.example.dev';

const cookieFor = (email: string, role: 'planner' | 'admin') =>
  `${SESSION_COOKIE}=${signSessionToken(privatePem, { email, role })}`;
const write = { [CSRF_HEADER]: '1', origin: ORIGIN };

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** An app with the session check, the authorization plugin and a few representative routes. */
function build(): { app: FastifyInstance; logs: Array<Record<string, unknown>> } {
  const logs: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim() !== '') logs.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });
  const instance = Fastify({ logger: { level: 'debug', stream } });
  registerSessionAuth(instance, { mode: 'session', publicKeyPem: publicPem, appOrigin: ORIGIN });
  registerAuthorization(instance);
  instance.get('/api/health', async () => ({ status: 'ok' }));
  instance.get('/api/things', async (request) => ({ user: request.user ?? null }));
  instance.get('/api/administrator', async () => ({ open: true }));
  instance.get('/api/admin', async () => ({ admin: 'root' }));
  instance.get('/api/admin/dimensions', async (request) => ({ user: request.user ?? null }));
  instance.post('/api/admin/measures', async () => ({ created: true }));
  instance.delete('/api/admin/measures/:id', async () => ({ deleted: true }));
  instance.get('/auth/login', async () => ({ signIn: true }));
  instance.get('/API/things', async () => ({ shouted: true }));
  app = instance;
  return { app: instance, logs };
}

describe('role-based access', () => {
  it('exposes the verified session as request.user for every authenticated route', async () => {
    const { app: instance } = build();
    for (const role of ['planner', 'admin'] as const) {
      const response = await instance.inject({
        method: 'GET',
        url: '/api/things',
        headers: { cookie: cookieFor(`${role}@example.com`, role) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ user: { email: `${role}@example.com`, role } });
    }
  });

  it('answers 403 with a clear message when a planner calls an admin route', async () => {
    const { app: instance } = build();
    const headers = { cookie: cookieFor('pat@example.com', 'planner'), ...write };
    for (const [method, url] of [
      ['GET', '/api/admin'],
      ['GET', '/api/admin/dimensions'],
      ['POST', '/api/admin/measures'],
      ['DELETE', '/api/admin/measures/7'],
    ] as const) {
      const response = await instance.inject({ method, url, headers });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json()).toEqual({
        error: {
          code: 'forbidden',
          message: 'Administrator access is required for this action',
        },
      });
    }
  });

  it('lets an admin call every admin route', async () => {
    const { app: instance } = build();
    const headers = { cookie: cookieFor('ada@example.com', 'admin'), ...write };
    const results = await Promise.all(
      (
        [
          ['GET', '/api/admin'],
          ['GET', '/api/admin/dimensions'],
          ['POST', '/api/admin/measures'],
          ['DELETE', '/api/admin/measures/7'],
        ] as const
      ).map(async ([method, url]) => (await instance.inject({ method, url, headers })).statusCode),
    );
    expect(results).toEqual([200, 200, 200, 200]);
  });

  it('answers 401 without a session on admin and other routes, and keeps /api/health open', async () => {
    const { app: instance } = build();
    for (const url of ['/api/admin/dimensions', '/api/things']) {
      const response = await instance.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'unauthenticated' } });
    }
    expect((await instance.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });

  it('leaves routes outside /api/ to their own checks, such as the sign-in routes', async () => {
    const { app: instance } = build();
    const response = await instance.inject({ method: 'GET', url: '/auth/login' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ signIn: true });
  });

  it('fails closed on an API path spelled in another case, which no session covers', async () => {
    const { app: instance } = build();
    const response = await instance.inject({
      method: 'GET',
      url: '/API/things',
      headers: { cookie: cookieFor('pat@example.com', 'planner') },
    });
    expect(response.statusCode).toBe(401);
  });

  it('only gates names below /api/admin, not ones that merely start with it', async () => {
    const { app: instance } = build();
    const response = await instance.inject({
      method: 'GET',
      url: '/api/administrator',
      headers: { cookie: cookieFor('pat@example.com', 'planner') },
    });
    expect(response.statusCode).toBe(200);
  });

  it('ignores the query string when it decides', async () => {
    const { app: instance } = build();
    const response = await instance.inject({
      method: 'GET',
      url: '/api/admin/dimensions?ok=/api/things',
      headers: { cookie: cookieFor('pat@example.com', 'planner') },
    });
    expect(response.statusCode).toBe(403);
  });

  it('logs every denial and every admin decision, with the user and role', async () => {
    const { app: instance, logs } = build();
    await instance.inject({
      method: 'GET',
      url: '/api/admin/dimensions',
      headers: { cookie: cookieFor('pat@example.com', 'planner') },
    });
    await instance.inject({
      method: 'GET',
      url: '/api/admin/dimensions',
      headers: { cookie: cookieFor('ada@example.com', 'admin') },
    });
    await instance.inject({ method: 'GET', url: '/api/things' });
    const decisions = logs.filter((line) => typeof line['decision'] === 'string');
    expect(decisions).toContainEqual(
      expect.objectContaining({
        decision: 'deny',
        reason: 'not_admin',
        user: 'pat@example.com',
        role: 'planner',
        route: '/api/admin/dimensions',
      }),
    );
    expect(decisions).toContainEqual(
      expect.objectContaining({
        decision: 'allow',
        user: 'ada@example.com',
        role: 'admin',
        route: '/api/admin/dimensions',
        level: 30,
      }),
    );
    expect(decisions).toContainEqual(
      expect.objectContaining({ decision: 'deny', reason: 'no_session' }),
    );
  });
});

describe('requireAdmin guard', () => {
  it('keeps one plugin closed even without the authorization hook', async () => {
    const instance = Fastify();
    registerSessionAuth(instance, { mode: 'session', publicKeyPem: publicPem, appOrigin: ORIGIN });
    await instance.register(async (scope) => {
      scope.addHook('preHandler', requireAdmin);
      scope.get('/api/anything', async () => ({ ok: true }));
    });
    app = instance;
    const get = (cookie?: string) =>
      instance.inject({
        method: 'GET',
        url: '/api/anything',
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      });
    expect((await get(cookieFor('pat@example.com', 'planner'))).statusCode).toBe(403);
    expect((await get(cookieFor('ada@example.com', 'admin'))).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(401);
  });

  it('answers 401 when no session was verified at all', async () => {
    const instance = Fastify();
    await instance.register(async (scope) => {
      scope.addHook('preHandler', requireAdmin);
      scope.get('/x', async () => ({ ok: true }));
    });
    app = instance;
    expect((await instance.inject({ method: 'GET', url: '/x' })).statusCode).toBe(401);
  });
});

describe('isAdminPath', () => {
  it.each([
    [ADMIN_PATH_PREFIX, true],
    ['/api/admin/dimensions', true],
    ['/api/ADMIN/dimensions', true],
    ['/api/administrator', false],
    ['/api/cells', false],
    ['/admin/dimensions', false],
  ])('%s -> %s', (path, expected) => {
    expect(isAdminPath(path)).toBe(expected);
  });
});
