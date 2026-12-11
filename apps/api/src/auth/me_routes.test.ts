import { SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import { SessionUserSchema } from '@demandpro/domain';
import { generateKeyPairSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { registerAuthorization } from './authorization';
import {
  loadSessionAuthOptions,
  registerSessionAuth,
  type SessionAuthOptions,
} from './session_auth';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ORIGIN = 'https://demandpro.example.dev';
const SESSION: SessionAuthOptions = { mode: 'session', publicKeyPem: publicPem, appOrigin: ORIGIN };

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function build(options: SessionAuthOptions, withAuthorization = true): FastifyInstance {
  const instance = buildApp();
  registerSessionAuth(instance, options);
  if (withAuthorization) registerAuthorization(instance);
  app = instance;
  return instance;
}

const me = (instance: FastifyInstance, cookie?: string) =>
  instance.inject({
    method: 'GET',
    url: '/api/me',
    ...(cookie === undefined ? {} : { headers: { cookie } }),
  });

const cookieFor = (email: string, role: 'planner' | 'admin', now = Date.now()) =>
  `${SESSION_COOKIE}=${signSessionToken(privatePem, { email, role }, now)}`;

describe('GET /api/me', () => {
  it('answers the planner session with role planner', async () => {
    const response = await me(build(SESSION), cookieFor('pat@example.com', 'planner'));
    expect(response.statusCode).toBe(200);
    expect(SessionUserSchema.parse(response.json())).toEqual({
      email: 'pat@example.com',
      role: 'planner',
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('answers the admin session with role admin', async () => {
    const response = await me(build(SESSION), cookieFor('ada@example.com', 'admin'));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ email: 'ada@example.com', role: 'admin' });
  });

  it('works the same without the authorization hook', async () => {
    const response = await me(build(SESSION, false), cookieFor('ada@example.com', 'admin'));
    expect(response.json()).toEqual({ email: 'ada@example.com', role: 'admin' });
  });

  it('answers 401 without a session', async () => {
    const response = await me(build(SESSION));
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'unauthenticated' } });
  });

  it('answers 401 for an expired session, so the SPA can refresh and retry', async () => {
    const response = await me(
      build(SESSION),
      cookieFor('pat@example.com', 'planner', Date.now() - 10 * 60_000),
    );
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'unauthenticated' } });
  });

  it('answers 401 for a forged session', async () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const forged = signSessionToken(
      other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      { email: 'ada@example.com', role: 'admin' },
    );
    const response = await me(build(SESSION), `${SESSION_COOKIE}=${forged}`);
    expect(response.statusCode).toBe(401);
  });

  it('answers the fixed dev user with AUTH_MODE=dev', async () => {
    const options = loadSessionAuthOptions({
      AUTH_MODE: 'dev',
      APP_ORIGIN: 'http://localhost:5173',
    });
    expect(options?.mode).toBe('dev');
    const response = await me(build(options as SessionAuthOptions));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ email: 'dev@demandpro.local', role: 'admin' });
  });

  it('refuses the dev stub when NODE_ENV=production', () => {
    expect(() => loadSessionAuthOptions({ NODE_ENV: 'production', AUTH_MODE: 'dev' })).toThrow(
      /refused/,
    );
  });
});
