import { SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import { generateKeyPairSync } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { buildLambdaApp } from '../lambda';
import {
  loadSessionAuthOptions,
  registerSessionAuth,
  type SessionAuthOptions,
} from './session_auth';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ORIGIN = 'https://demandpro.example.dev';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function build(options: SessionAuthOptions): FastifyInstance {
  const instance = buildApp();
  registerSessionAuth(instance, options);
  instance.get('/api/whoami', async (request) => request.sessionUser ?? null);
  instance.post('/api/things', async (request) => ({ by: request.sessionUser?.email }));
  app = instance;
  return instance;
}

const cookieFor = (email: string, role: 'planner' | 'admin', now = Date.now()) =>
  `${SESSION_COOKIE}=${signSessionToken(privatePem, { email, role }, now)}`;

describe('session verification', () => {
  const options: SessionAuthOptions = {
    mode: 'session',
    publicKeyPem: publicPem,
    appOrigin: ORIGIN,
  };

  it('exposes the verified user on the request', async () => {
    const response = await build(options).inject({
      method: 'GET',
      url: '/api/whoami',
      headers: { cookie: cookieFor('ann@example.com', 'admin') },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ email: 'ann@example.com', role: 'admin' });
  });

  it('answers 401 without a session, with a bad signature and with an expired token', async () => {
    const instance = build(options);
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const forged = signSessionToken(
      other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      { email: 'a@example.com', role: 'admin' },
    );
    for (const cookie of [
      undefined,
      `${SESSION_COOKIE}=garbage`,
      `${SESSION_COOKIE}=${forged}`,
      cookieFor('a@example.com', 'planner', Date.now() - 10 * 60_000),
    ]) {
      const response = await instance.inject({
        method: 'GET',
        url: '/api/whoami',
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'unauthenticated' } });
    }
  });

  it('leaves the liveness check open', async () => {
    const response = await build(options).inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
  });

  it('requires the CSRF header and a matching Origin on state-changing requests', async () => {
    const instance = build(options);
    const cookie = cookieFor('ann@example.com', 'planner');
    const send = (headers: Record<string, string>) =>
      instance.inject({ method: 'POST', url: '/api/things', headers: { cookie, ...headers } });
    expect((await send({ origin: ORIGIN })).statusCode).toBe(403);
    expect((await send({ 'x-demandpro-request': '1' })).statusCode).toBe(403);
    expect(
      (await send({ 'x-demandpro-request': '1', origin: 'https://evil.example' })).statusCode,
    ).toBe(403);
    const allowed = await send({ 'x-demandpro-request': '1', origin: ORIGIN });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ by: 'ann@example.com' });
  });

  it('checks authentication before CSRF', async () => {
    const response = await build(options).inject({ method: 'POST', url: '/api/things' });
    expect(response.statusCode).toBe(401);
  });

  it('does not require the CSRF header on reads', async () => {
    const response = await build(options).inject({
      method: 'GET',
      url: '/api/whoami',
      headers: { cookie: cookieFor('ann@example.com', 'planner') },
    });
    expect(response.statusCode).toBe(200);
  });

  it('refuses to start without a public key', () => {
    expect(() => registerSessionAuth(Fastify(), { mode: 'session' })).toThrow(/public key/);
  });
});

describe('AUTH_MODE=dev', () => {
  it('uses the fixed dev user without a cookie', async () => {
    const response = await build({ mode: 'dev' }).inject({ method: 'GET', url: '/api/whoami' });
    expect(response.json()).toEqual({ email: 'dev@demandpro.local', role: 'admin' });
  });

  it('still requires the CSRF header on writes', async () => {
    const instance = build({ mode: 'dev', appOrigin: 'http://localhost:5173' });
    expect((await instance.inject({ method: 'POST', url: '/api/things' })).statusCode).toBe(403);
    const ok = await instance.inject({
      method: 'POST',
      url: '/api/things',
      headers: { 'x-demandpro-request': '1', origin: 'http://localhost:5173' },
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe('loadSessionAuthOptions', () => {
  it('is unset outside production when nothing is configured', () => {
    expect(loadSessionAuthOptions({})).toBeUndefined();
  });

  it('requires session settings in production', () => {
    expect(() => loadSessionAuthOptions({ NODE_ENV: 'production' })).toThrow(/SESSION_PUBLIC_KEY/);
    expect(() =>
      loadSessionAuthOptions({ NODE_ENV: 'production', SESSION_PUBLIC_KEY: publicPem }),
    ).toThrow(/APP_ORIGIN/);
    expect(
      loadSessionAuthOptions({
        NODE_ENV: 'production',
        SESSION_PUBLIC_KEY: publicPem,
        APP_ORIGIN: ORIGIN,
      }),
    ).toEqual({ mode: 'session', publicKeyPem: publicPem, appOrigin: ORIGIN });
  });

  it('refuses dev mode in production and unknown modes anywhere', () => {
    expect(() => loadSessionAuthOptions({ NODE_ENV: 'production', AUTH_MODE: 'dev' })).toThrow(
      /refused/,
    );
    expect(() => loadSessionAuthOptions({ AUTH_MODE: 'basic' })).toThrow(/AUTH_MODE/);
  });

  it('allows dev mode outside production', () => {
    expect(loadSessionAuthOptions({ AUTH_MODE: 'dev' })).toEqual({ mode: 'dev' });
  });
});

describe('Lambda app', () => {
  it('rejects unverified origins before looking at the session', async () => {
    app = buildLambdaApp('origin-secret', undefined, {
      mode: 'session',
      publicKeyPem: publicPem,
      appOrigin: ORIGIN,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/whoami',
      headers: { cookie: cookieFor('a@example.com', 'admin') },
    });
    expect(response.statusCode).toBe(403);
  });

  it('authenticates /api routes when session auth is configured', async () => {
    app = buildLambdaApp(undefined, undefined, {
      mode: 'session',
      publicKeyPem: publicPem,
      appOrigin: ORIGIN,
    });
    expect((await app.inject({ method: 'GET', url: '/api/unknown' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });
});
