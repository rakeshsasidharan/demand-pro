import type { AccessListLogger } from './access_lists';
import { CSRF_HEADER } from './handler_constants';
import { clearCookie, serializeCookie } from './cookies';
import { deriveKey, safeEqual, signBlob, verifyBlob } from './encoding';
import { DEV_USER, type AuthConfig } from './config';
import {
  IdTokenError,
  buildAuthorizationUrl,
  createPkce,
  randomToken,
  type GoogleClient,
  type VerifiedIdentity,
} from './google';
import {
  REFRESH_COOKIE,
  REFRESH_TTL_SECONDS,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  signSessionToken,
  type Role,
} from './session_tokens';

export const LOGIN_STATE_COOKIE = '__Host-dp_login';
const LOGIN_STATE_TTL_SECONDS = 10 * 60;
export const NO_ACCESS_MESSAGE = 'Your account does not have access to DemandPro';
export const SIGNED_OUT_PATH = '/signed-out';

/** A request reduced to what the auth routes need. Header names are lower-case. */
export interface AuthRequest {
  method: string;
  path: string;
  query: Readonly<Record<string, string | undefined>>;
  headers: Readonly<Record<string, string | undefined>>;
  cookies: Readonly<Record<string, string | undefined>>;
}

export interface AuthResponse {
  statusCode: number;
  headers: Record<string, string>;
  cookies: string[];
  body: string;
}

export interface GoogleOperations {
  client(): Promise<GoogleClient>;
  /** Exchanges the code and returns the validated identity. */
  identify(input: {
    client: GoogleClient;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    nonce: string;
  }): Promise<VerifiedIdentity>;
}

export interface AuthDependencies {
  config: AuthConfig;
  google: GoogleOperations;
  roleFor(email: string): Promise<Role | undefined>;
  /** PEM of the ES256 session signing key; also the root of the refresh/login-state MAC keys. */
  signingKeyPem(): Promise<string>;
  logger: AccessListLogger;
  now?: () => number;
}

interface LoginState {
  state: string;
  nonce: string;
  verifier: string;
  exp: number;
}

interface RefreshPayload {
  sub: string;
  exp: number;
}

const HTML_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(
  statusCode: number,
  title: string,
  message: string,
  cookies: string[] = [],
): AuthResponse {
  return {
    statusCode,
    headers: HTML_HEADERS,
    cookies,
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/">Back to DemandPro</a></p></main></body></html>`,
  };
}

function json(statusCode: number, value: unknown, cookies: string[] = []): AuthResponse {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    cookies,
    body: JSON.stringify(value),
  };
}

function redirect(statusCode: 302 | 303, location: string, cookies: string[] = []): AuthResponse {
  return { statusCode, headers: { location, 'cache-control': 'no-store' }, cookies, body: '' };
}

/**
 * The auth routes of tech spec §15.4 as a pure request-to-response function, so the same
 * code runs in the auth Lambda and in the local dev server.
 */
export function createAuthHandler(
  deps: AuthDependencies,
): (request: AuthRequest) => Promise<AuthResponse> {
  const now = deps.now ?? Date.now;
  const { config, logger } = deps;
  const redirectUri = `${config.appOrigin}/auth/callback`;

  const sessionCookie = async (email: string, role: Role): Promise<string> =>
    serializeCookie(
      SESSION_COOKIE,
      signSessionToken(await deps.signingKeyPem(), { email, role }, now()),
      { maxAgeSeconds: SESSION_TTL_SECONDS },
    );

  const refreshCookie = async (email: string): Promise<string> => {
    const payload: RefreshPayload = {
      sub: email,
      exp: Math.floor(now() / 1000) + REFRESH_TTL_SECONDS,
    };
    const token = signBlob(payload, deriveKey(await deps.signingKeyPem(), 'refresh'));
    return serializeCookie(REFRESH_COOKIE, token, {
      maxAgeSeconds: REFRESH_TTL_SECONDS,
      path: '/auth',
    });
  };

  const clearAll = (): string[] => [
    clearCookie(SESSION_COOKIE),
    clearCookie(REFRESH_COOKIE, '/auth'),
  ];

  /** Cookies are SameSite=Lax, so state-changing calls also need the header and a matching Origin. */
  const csrfFailure = (request: AuthRequest): AuthResponse | undefined => {
    if (request.headers[CSRF_HEADER] !== '1') {
      return json(403, { error: { code: 'csrf', message: `Missing ${CSRF_HEADER} header` } });
    }
    const origin = request.headers['origin'];
    if (origin === undefined || !safeEqual(origin, config.appOrigin)) {
      return json(403, { error: { code: 'csrf', message: 'Origin not allowed' } });
    }
    return undefined;
  };

  const startSession = async (email: string, role: Role): Promise<string[]> => [
    await sessionCookie(email, role),
    await refreshCookie(email),
  ];

  const login = async (): Promise<AuthResponse> => {
    if (config.mode === 'dev') {
      logger.info('dev sign-in', { email: DEV_USER.email, decision: 'allow' });
      return redirect(302, '/', await startSession(DEV_USER.email, DEV_USER.role));
    }
    const client = await deps.google.client();
    const pkce = createPkce();
    const login: LoginState = {
      state: randomToken(),
      nonce: randomToken(),
      verifier: pkce.verifier,
      exp: Math.floor(now() / 1000) + LOGIN_STATE_TTL_SECONDS,
    };
    const cookie = serializeCookie(
      LOGIN_STATE_COOKIE,
      signBlob(login, deriveKey(await deps.signingKeyPem(), 'login-state')),
      { maxAgeSeconds: LOGIN_STATE_TTL_SECONDS },
    );
    return redirect(
      302,
      buildAuthorizationUrl({
        clientId: client.clientId,
        redirectUri,
        state: login.state,
        nonce: login.nonce,
        codeChallenge: pkce.challenge,
      }),
      [cookie],
    );
  };

  const readLoginState = async (request: AuthRequest): Promise<LoginState | undefined> => {
    const cookie = request.cookies[LOGIN_STATE_COOKIE];
    if (cookie === undefined) return undefined;
    const value = verifyBlob(cookie, deriveKey(await deps.signingKeyPem(), 'login-state')) as
      Partial<LoginState> | undefined;
    if (
      value === undefined ||
      typeof value.state !== 'string' ||
      typeof value.nonce !== 'string' ||
      typeof value.verifier !== 'string' ||
      typeof value.exp !== 'number' ||
      value.exp * 1000 <= now()
    ) {
      return undefined;
    }
    return { state: value.state, nonce: value.nonce, verifier: value.verifier, exp: value.exp };
  };

  const callback = async (request: AuthRequest): Promise<AuthResponse> => {
    const clearLogin = clearCookie(LOGIN_STATE_COOKIE);
    const failure = (message: string, detail: string): AuthResponse => {
      logger.error('sign-in failed', { reason: detail });
      return page(400, 'Sign-in failed', message, [clearLogin]);
    };
    if (request.query['error'] !== undefined) {
      return failure('Google did not complete the sign-in. Please try again.', 'provider_error');
    }
    const login = await readLoginState(request);
    const state = request.query['state'];
    const code = request.query['code'];
    if (login === undefined || state === undefined || !safeEqual(state, login.state)) {
      return failure(
        'The sign-in request expired or was not started here. Please try again.',
        'state',
      );
    }
    if (code === undefined || code === '')
      return failure('Google returned no sign-in code.', 'no_code');

    let identity: VerifiedIdentity;
    try {
      identity = await deps.google.identify({
        client: await deps.google.client(),
        code,
        codeVerifier: login.verifier,
        redirectUri,
        nonce: login.nonce,
      });
    } catch (error) {
      const reason = error instanceof IdTokenError ? error.message : 'token exchange failed';
      return failure('We could not verify your Google sign-in. Please try again.', reason);
    }

    const role = await deps.roleFor(identity.email);
    if (role === undefined) {
      logger.info('sign-in denied', { email: identity.email, decision: 'deny' });
      return page(403, 'No access', NO_ACCESS_MESSAGE, [clearLogin, ...clearAll()]);
    }
    logger.info('sign-in allowed', { email: identity.email, role, decision: 'allow' });
    return redirect(302, '/', [clearLogin, ...(await startSession(identity.email, role))]);
  };

  const refresh = async (request: AuthRequest): Promise<AuthResponse> => {
    const blocked = csrfFailure(request);
    if (blocked) return blocked;
    const cookie = request.cookies[REFRESH_COOKIE];
    const payload =
      cookie === undefined
        ? undefined
        : (verifyBlob(cookie, deriveKey(await deps.signingKeyPem(), 'refresh')) as
            Partial<RefreshPayload> | undefined);
    if (
      payload === undefined ||
      typeof payload.sub !== 'string' ||
      typeof payload.exp !== 'number' ||
      payload.exp * 1000 <= now()
    ) {
      return json(
        401,
        { error: { code: 'unauthenticated', message: 'Sign in again' } },
        clearAll(),
      );
    }
    // The allowlist is checked again, so a removed user loses access within the cache time
    // plus the session lifetime.
    const role = await deps.roleFor(payload.sub);
    if (role === undefined) {
      logger.info('refresh denied', { email: payload.sub, decision: 'deny' });
      return json(403, { error: { code: 'forbidden', message: NO_ACCESS_MESSAGE } }, clearAll());
    }
    return json(200, { email: payload.sub, role }, [await sessionCookie(payload.sub, role)]);
  };

  const logout = (request: AuthRequest): AuthResponse => {
    const blocked = csrfFailure(request);
    if (blocked) return blocked;
    return redirect(303, SIGNED_OUT_PATH, clearAll());
  };

  return async (request) => {
    const route = request.path.replace(/\/+$/, '');
    const expectedMethod =
      route === '/auth/login' || route === '/auth/callback'
        ? 'GET'
        : route === '/auth/refresh' || route === '/auth/logout'
          ? 'POST'
          : undefined;
    if (expectedMethod === undefined)
      return json(404, { error: { code: 'not_found', message: 'Not found' } });
    if (request.method !== expectedMethod) {
      return {
        ...json(405, { error: { code: 'method_not_allowed', message: 'Method not allowed' } }),
        headers: { 'content-type': 'application/json', allow: expectedMethod },
      };
    }
    try {
      switch (route) {
        case '/auth/login':
          return await login();
        case '/auth/callback':
          return await callback(request);
        case '/auth/refresh':
          return await refresh(request);
        default:
          return logout(request);
      }
    } catch (error) {
      logger.error('auth request failed', {
        route,
        reason: error instanceof Error ? error.message : String(error),
      });
      return json(500, { error: { code: 'internal_error', message: 'Internal server error' } });
    }
  };
}
