import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuthHandlerFromEnv } from '@demandpro/auth/handler';
import { registerAuthRoutes } from './auth_routes';
import { registerAuthorization } from './authorization';
import { loadSessionAuthOptions, registerSessionAuth } from './session_auth';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const silent = { info: () => undefined, error: () => undefined };

function build(): FastifyInstance {
  app = Fastify();
  registerAuthRoutes(
    app,
    createAuthHandlerFromEnv({ AUTH_MODE: 'dev', APP_ORIGIN: 'http://localhost:5173' }, silent),
  );
  return app;
}

/** An app wired the way `server.ts` wires the local stack: dev session, role checks, /auth. */
function buildLikeServer(): FastifyInstance {
  const env = { AUTH_MODE: 'dev', APP_ORIGIN: 'http://localhost:5173' };
  const options = loadSessionAuthOptions(env);
  if (options === undefined) throw new Error('dev auth options expected');
  app = Fastify();
  registerSessionAuth(app, options);
  registerAuthorization(app);
  app.get('/api/me', async (request) => ({ user: request.user ?? null }));
  registerAuthRoutes(app, createAuthHandlerFromEnv(env, silent));
  return app;
}

describe('local /auth routes', () => {
  it('signs in the dev user, setting both cookies and redirecting home', async () => {
    const response = await build().inject({ method: 'GET', url: '/auth/login' });
    expect(response.statusCode).toBe(302);
    expect(response.headers['location']).toBe('/');
    const cookies = [response.headers['set-cookie']].flat();
    expect(cookies).toHaveLength(2);
    expect(cookies.join('|')).toContain('__Host-dp_session=');
    expect(cookies.join('|')).toContain('__Secure-dp_refresh=');
  });

  it('runs the same CSRF checks as the Lambda', async () => {
    const instance = build();
    expect((await instance.inject({ method: 'POST', url: '/auth/logout' })).statusCode).toBe(403);
    const ok = await instance.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { 'x-demandpro-request': '1', origin: 'http://localhost:5173' },
    });
    expect(ok.statusCode).toBe(303);
  });

  it('answers 404 for unknown auth paths', async () => {
    expect((await build().inject({ method: 'GET', url: '/auth/nope?x=1' })).statusCode).toBe(404);
  });

  it('signs in with the role checks registered, as the local server does', async () => {
    const instance = buildLikeServer();
    const login = await instance.inject({ method: 'GET', url: '/auth/login' });
    expect(login.statusCode).toBe(302);
    expect(login.headers['location']).toBe('/');
    const logout = await instance.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { 'x-demandpro-request': '1', origin: 'http://localhost:5173' },
    });
    expect(logout.statusCode).toBe(303);
    const me = await instance.inject({ method: 'GET', url: '/api/me' });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ user: { email: 'dev@demandpro.local', role: 'admin' } });
  });
});
