import {
  CSRF_HEADER,
  DEV_USER,
  SESSION_COOKIE,
  parseCookieHeader,
  verifySessionToken,
  type Role,
} from '@demandpro/auth';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/** The signed-in user a verified session carries. #19 builds role checks on this. */
export interface SessionUser {
  email: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by {@link registerSessionAuth} on every authenticated `/api/*` request. */
    sessionUser?: SessionUser;
  }
}

export interface SessionAuthOptions {
  mode: 'session' | 'dev';
  /** PEM public key that verifies session JWTs (`SESSION_PUBLIC_KEY`). */
  publicKeyPem?: string;
  /** `APP_ORIGIN`; state-changing requests must carry it as their Origin. */
  appOrigin?: string;
  now?: () => number;
}

/** Routes reachable without a session: the liveness check used by smoke tests. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set(['/api/health']);
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

function unauthorized(message: string) {
  return { error: { code: 'unauthenticated', message } };
}

function forbidden(message: string) {
  return { error: { code: 'forbidden', message } };
}

/**
 * Reads `NODE_ENV`, `AUTH_MODE`, `SESSION_PUBLIC_KEY` and `APP_ORIGIN` (tech spec §14).
 * `AUTH_MODE=dev` is refused in production. Returns `undefined` only outside production
 * when neither `AUTH_MODE` nor `SESSION_PUBLIC_KEY` is set, so unit tests can build the app
 * without credentials; production always authenticates.
 */
export function loadSessionAuthOptions(
  env: Readonly<Record<string, string | undefined>>,
): SessionAuthOptions | undefined {
  const production = env['NODE_ENV'] === 'production';
  const mode = env['AUTH_MODE'];
  const publicKey = env['SESSION_PUBLIC_KEY'];
  if (!production && mode === undefined && publicKey === undefined) return undefined;
  const resolved = mode ?? 'session';
  if (resolved !== 'session' && resolved !== 'dev') {
    throw new Error(`AUTH_MODE must be "session" or "dev", got "${resolved}"`);
  }
  if (resolved === 'dev' && production) {
    throw new Error('AUTH_MODE=dev is refused when NODE_ENV=production');
  }
  const appOrigin = env['APP_ORIGIN'];
  if (resolved === 'session') {
    if (publicKey === undefined || publicKey === '')
      throw new Error('SESSION_PUBLIC_KEY is required');
    if (appOrigin === undefined || appOrigin === '') throw new Error('APP_ORIGIN is required');
  }
  return {
    mode: resolved,
    ...(publicKey === undefined || publicKey === '' ? {} : { publicKeyPem: publicKey }),
    ...(appOrigin === undefined || appOrigin === '' ? {} : { appOrigin }),
  };
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Authenticates every `/api/*` request except the liveness check (tech spec §15.4):
 * the session JWT is verified with the public key (no network call), and state-changing
 * requests must also carry `X-DemandPro-Request: 1` and an `Origin` equal to the app origin.
 * Answers 401 without a valid session and 403 when the CSRF checks fail.
 */
export function registerSessionAuth(app: FastifyInstance, options: SessionAuthOptions): void {
  if (options.mode === 'session' && (options.publicKeyPem ?? '') === '') {
    throw new Error('a session public key is required outside dev mode');
  }
  app.decorateRequest('sessionUser', undefined);
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    if (!path.startsWith('/api/') || PUBLIC_PATHS.has(path)) return;

    if (options.mode === 'dev') {
      request.sessionUser = { email: DEV_USER.email, role: DEV_USER.role };
    } else {
      const token = parseCookieHeader(header(request, 'cookie'))[SESSION_COOKIE];
      const verification =
        token === undefined
          ? undefined
          : verifySessionToken(token, options.publicKeyPem as string, options.now?.());
      if (verification === undefined || !verification.ok) {
        // The SPA calls /auth/refresh on any 401 and retries once.
        request.log.info(
          { decision: 'deny', reason: verification?.reason ?? 'no_session' },
          'unauthenticated',
        );
        return reply.code(401).send(unauthorized('Sign in to continue'));
      }
      request.sessionUser = { email: verification.claims.sub, role: verification.claims.role };
    }

    if (!SAFE_METHODS.has(request.method)) {
      if (header(request, CSRF_HEADER) !== '1') {
        return reply.code(403).send(forbidden(`Missing ${CSRF_HEADER} header`));
      }
      if (options.appOrigin !== undefined && header(request, 'origin') !== options.appOrigin) {
        return reply.code(403).send(forbidden('Origin not allowed'));
      }
    }
    return undefined;
  });
}
