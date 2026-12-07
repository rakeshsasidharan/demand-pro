import { describe, expect, it, vi } from 'vitest';
import { AccessListCache } from './access_lists';
import { parseCookieHeader } from './cookies';
import { GoogleIdTokenVerifier, exchangeCodeForIdToken, type GoogleClient } from './google';
import {
  LOGIN_STATE_COOKIE,
  NO_ACCESS_MESSAGE,
  createAuthHandler,
  type AuthRequest,
  type AuthResponse,
} from './handler';
import { CSRF_HEADER } from './handler_constants';
import { REFRESH_COOKIE, SESSION_COOKIE, verifySessionToken } from './session_tokens';
import { APP_ORIGIN, CLIENT_ID, MockGoogle, createSessionKeyPair } from './test_support';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

interface Harness {
  handle: (request: Partial<AuthRequest> & { path: string }) => Promise<AuthResponse>;
  google: MockGoogle;
  advance(ms: number): void;
  publicPem: string;
  logger: { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  setLists(lists: { allowed: string[]; admins: string[] }): void;
}

function harness(options: { mode?: 'session' | 'dev'; failLists?: boolean } = {}): Harness {
  let now = NOW;
  const keys = createSessionKeyPair();
  const google = new MockGoogle(() => now);
  const client: GoogleClient = { clientId: CLIENT_ID, clientSecret: 'secret' };
  const verifier = new GoogleIdTokenVerifier({
    fetchFn: google.fetch,
    clientId: CLIENT_ID,
    now: () => now,
  });
  const logger = { info: vi.fn(), error: vi.fn() };
  let lists = { allowed: ['planner@example.com'], admins: ['admin@example.com'] };
  const access = new AccessListCache(
    {
      read: () =>
        options.failLists === true ? Promise.reject(new Error('ssm down')) : Promise.resolve(lists),
    },
    { now: () => now, logger },
  );
  const handler = createAuthHandler({
    config: { mode: options.mode ?? 'session', appOrigin: APP_ORIGIN },
    logger,
    now: () => now,
    signingKeyPem: () => Promise.resolve(keys.privatePem),
    roleFor: (email) => access.roleFor(email),
    google: {
      client: () => Promise.resolve(client),
      identify: async (input) =>
        verifier.verify(await exchangeCodeForIdToken(google.fetch, input), input.nonce),
    },
  });
  return {
    google,
    logger,
    publicPem: keys.publicPem,
    advance: (ms) => {
      now += ms;
    },
    setLists: (next) => {
      lists = next;
    },
    handle: (request) =>
      handler({ method: 'GET', query: {}, headers: {}, cookies: {}, ...request }),
  };
}

/** Collapses Set-Cookie headers into the cookie jar a browser would hold. */
function jar(
  responses: AuthResponse[],
  initial: Record<string, string> = {},
): Record<string, string> {
  const cookies = { ...initial };
  for (const response of responses) {
    for (const setCookie of response.cookies) {
      const [pair, ...attributes] = setCookie.split('; ') as [string, ...string[]];
      const [name, value = ''] = pair.split('=') as [string, string?];
      if (attributes.includes('Max-Age=0')) delete cookies[name];
      else cookies[name] = value;
    }
  }
  return cookies;
}

async function signIn(
  h: Harness,
  email: string,
): Promise<{ callback: AuthResponse; cookies: Record<string, string> }> {
  h.google.email = email;
  const login = await h.handle({ path: '/auth/login' });
  const url = new URL(login.headers['location'] as string);
  h.google.expectNonce(url.searchParams.get('nonce') as string);
  const loginCookies = jar([login]);
  const callback = await h.handle({
    path: '/auth/callback',
    query: { state: url.searchParams.get('state') as string, code: 'auth-code' },
    cookies: loginCookies,
  });
  return { callback, cookies: jar([callback], loginCookies) };
}

const post = (
  path: string,
  cookies: Record<string, string>,
  headers: Record<string, string> = {},
) => ({
  method: 'POST',
  path,
  cookies,
  headers: { [CSRF_HEADER]: '1', origin: APP_ORIGIN, ...headers },
});

describe('GET /auth/login', () => {
  it('redirects to Google with PKCE and sets a signed, short-lived login-state cookie', async () => {
    const h = harness();
    const response = await h.handle({ path: '/auth/login' });
    expect(response.statusCode).toBe(302);
    const url = new URL(response.headers['location'] as string);
    expect(url.hostname).toBe('accounts.google.com');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(`${APP_ORIGIN}/auth/callback`);
    expect(response.cookies).toHaveLength(1);
    expect(response.cookies[0]).toMatch(
      new RegExp(
        `^${LOGIN_STATE_COOKIE}=[^;]+; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`,
      ),
    );
  });
});

describe('sign-in flow with a mock OIDC provider', () => {
  it('signs in a planner and an admin with the right roles and cookie attributes', async () => {
    for (const [email, role] of [
      ['planner@example.com', 'planner'],
      ['ADMIN@example.com', 'admin'],
    ] as const) {
      const h = harness();
      const { callback, cookies } = await signIn(h, email);
      expect(callback.statusCode).toBe(302);
      expect(callback.headers['location']).toBe('/');
      const verified = verifySessionToken(cookies[SESSION_COOKIE] as string, h.publicPem, NOW);
      expect(verified).toMatchObject({ ok: true, claims: { sub: email.toLowerCase(), role } });
      expect(cookies[LOGIN_STATE_COOKIE]).toBeUndefined();
      const session = callback.cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
      expect(session).toContain('Max-Age=300');
      expect(session).toContain('Path=/;');
      expect(session).not.toContain('Domain');
      const refresh = callback.cookies.find((c) => c.startsWith(`${REFRESH_COOKIE}=`));
      expect(refresh).toContain('Max-Age=28800');
      expect(refresh).toContain('Path=/auth;');
      expect(h.logger.info).toHaveBeenCalledWith(
        'sign-in allowed',
        expect.objectContaining({ decision: 'allow' }),
      );
    }
  });

  it('shows the no-access message to an unlisted Google user and sets no session', async () => {
    const h = harness();
    const { callback, cookies } = await signIn(h, 'stranger@example.com');
    expect(callback.statusCode).toBe(403);
    expect(callback.body).toContain(NO_ACCESS_MESSAGE);
    expect(cookies[SESSION_COOKIE]).toBeUndefined();
    expect(h.logger.info).toHaveBeenCalledWith('sign-in denied', {
      email: 'stranger@example.com',
      decision: 'deny',
    });
  });

  it('denies everyone when the access lists cannot be read', async () => {
    const h = harness({ failLists: true });
    const { callback } = await signIn(h, 'planner@example.com');
    expect(callback.statusCode).toBe(403);
    expect(callback.body).toContain(NO_ACCESS_MESSAGE);
  });

  it('denies everyone when the access lists are empty', async () => {
    const h = harness();
    h.setLists({ allowed: [], admins: [] });
    const { callback } = await signIn(h, 'planner@example.com');
    expect(callback.statusCode).toBe(403);
  });

  it('rejects a callback whose state does not match the login cookie', async () => {
    const h = harness();
    const login = await h.handle({ path: '/auth/login' });
    const response = await h.handle({
      path: '/auth/callback',
      query: { state: 'forged', code: 'c' },
      cookies: jar([login]),
    });
    expect(response.statusCode).toBe(400);
    expect(
      response.cookies.some((c) => c.startsWith(`${SESSION_COOKIE}=`) && !c.includes('Max-Age=0')),
    ).toBe(false);
  });

  it('rejects a callback without the login cookie, with an expired one, or with a tampered one', async () => {
    const h = harness();
    const login = await h.handle({ path: '/auth/login' });
    const state = new URL(login.headers['location'] as string).searchParams.get('state') as string;
    const cookies = jar([login]);
    expect(
      (await h.handle({ path: '/auth/callback', query: { state, code: 'c' } })).statusCode,
    ).toBe(400);
    h.advance(601_000);
    expect(
      (await h.handle({ path: '/auth/callback', query: { state, code: 'c' }, cookies })).statusCode,
    ).toBe(400);
    const tampered = { [LOGIN_STATE_COOKIE]: `x${cookies[LOGIN_STATE_COOKIE]}` };
    expect(
      (await h.handle({ path: '/auth/callback', query: { state, code: 'c' }, cookies: tampered }))
        .statusCode,
    ).toBe(400);
  });

  it('rejects an ID token with the wrong nonce or an unverified email', async () => {
    for (const overrides of [{ nonce: 'replayed' }, { email_verified: false }]) {
      const h = harness();
      h.google.claimOverrides = overrides;
      const { callback, cookies } = await signIn(h, 'planner@example.com');
      expect(callback.statusCode).toBe(400);
      expect(cookies[SESSION_COOKIE]).toBeUndefined();
    }
  });

  it('reports a failed code exchange and a provider error', async () => {
    const h = harness();
    h.google.tokenStatus = 400;
    expect((await signIn(h, 'planner@example.com')).callback.statusCode).toBe(400);
    const response = await h.handle({ path: '/auth/callback', query: { error: 'access_denied' } });
    expect(response.statusCode).toBe(400);
  });

  it('does not leak details when the token exchange throws', async () => {
    const h = harness();
    h.google.tokenStatus = 500;
    h.google.claimOverrides = {};
    const login = await h.handle({ path: '/auth/login' });
    const url = new URL(login.headers['location'] as string);
    const response = await h.handle({
      path: '/auth/callback',
      query: { state: url.searchParams.get('state') as string, code: 'c' },
      cookies: jar([login]),
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('500');
  });
});

describe('POST /auth/refresh', () => {
  it('issues a new session cookie for a listed user', async () => {
    const h = harness();
    const { cookies } = await signIn(h, 'planner@example.com');
    h.advance(240_000);
    const response = await h.handle(post('/auth/refresh', cookies));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ email: 'planner@example.com', role: 'planner' });
    const fresh = jar([response], cookies);
    expect(
      verifySessionToken(fresh[SESSION_COOKIE] as string, h.publicPem, NOW + 240_000),
    ).toMatchObject({
      ok: true,
      claims: { sub: 'planner@example.com', role: 'planner' },
    });
  });

  it('blocks a removed user within the cache time and clears their cookies', async () => {
    const h = harness();
    const { cookies } = await signIn(h, 'planner@example.com');
    h.setLists({ allowed: [], admins: ['admin@example.com'] });
    h.advance(61_000);
    const response = await h.handle(post('/auth/refresh', cookies));
    expect(response.statusCode).toBe(403);
    expect(jar([response], cookies)[SESSION_COOKIE]).toBeUndefined();
    expect(jar([response], cookies)[REFRESH_COOKIE]).toBeUndefined();
  });

  it('picks up a role change on refresh', async () => {
    const h = harness();
    const { cookies } = await signIn(h, 'planner@example.com');
    h.setLists({ allowed: [], admins: ['planner@example.com'] });
    h.advance(61_000);
    const response = await h.handle(post('/auth/refresh', cookies));
    expect(JSON.parse(response.body)).toEqual({ email: 'planner@example.com', role: 'admin' });
  });

  it('answers 401 without a refresh cookie, with an expired one, or with a forged one', async () => {
    const h = harness();
    const { cookies } = await signIn(h, 'planner@example.com');
    expect((await h.handle(post('/auth/refresh', {}))).statusCode).toBe(401);
    expect(
      (await h.handle(post('/auth/refresh', { [REFRESH_COOKIE]: 'forged.value' }))).statusCode,
    ).toBe(401);
    h.advance(8 * 3600 * 1000 + 1000);
    expect((await h.handle(post('/auth/refresh', cookies))).statusCode).toBe(401);
  });

  it('does not accept the session or login cookie value as a refresh token', async () => {
    const h = harness();
    const { cookies } = await signIn(h, 'planner@example.com');
    const login = await h.handle({ path: '/auth/login' });
    const loginCookie = jar([login])[LOGIN_STATE_COOKIE] as string;
    for (const value of [cookies[SESSION_COOKIE] as string, loginCookie]) {
      expect((await h.handle(post('/auth/refresh', { [REFRESH_COOKIE]: value }))).statusCode).toBe(
        401,
      );
    }
  });

  it('requires the CSRF header and a matching Origin', async () => {
    const h = harness();
    const { cookies } = await signIn(h, 'planner@example.com');
    const noHeader = { ...post('/auth/refresh', cookies), headers: { origin: APP_ORIGIN } };
    const noOrigin = { ...post('/auth/refresh', cookies), headers: { [CSRF_HEADER]: '1' } };
    const badOrigin = post('/auth/refresh', cookies, { origin: 'https://evil.example' });
    for (const request of [noHeader, noOrigin, badOrigin]) {
      expect((await h.handle(request)).statusCode).toBe(403);
    }
  });
});

describe('POST /auth/logout', () => {
  it('clears both cookies and redirects to the signed-out page', async () => {
    const h = harness();
    const { cookies } = await signIn(h, 'planner@example.com');
    const response = await h.handle(post('/auth/logout', cookies));
    expect(response.statusCode).toBe(303);
    expect(response.headers['location']).toBe('/signed-out');
    const after = jar([response], cookies);
    expect(after[SESSION_COOKIE]).toBeUndefined();
    expect(after[REFRESH_COOKIE]).toBeUndefined();
    expect(response.cookies.find((c) => c.startsWith(REFRESH_COOKIE))).toContain('Path=/auth');
  });

  it('requires the CSRF header', async () => {
    const h = harness();
    expect((await h.handle({ method: 'POST', path: '/auth/logout' })).statusCode).toBe(403);
  });
});

describe('AUTH_MODE=dev', () => {
  it('signs in the fixed dev user without Google', async () => {
    const h = harness({ mode: 'dev' });
    const response = await h.handle({ path: '/auth/login' });
    expect(response.statusCode).toBe(302);
    expect(response.headers['location']).toBe('/');
    const cookies = jar([response]);
    expect(verifySessionToken(cookies[SESSION_COOKIE] as string, h.publicPem, NOW)).toMatchObject({
      ok: true,
      claims: { sub: 'dev@demandpro.local', role: 'admin' },
    });
  });
});

describe('routing', () => {
  it('answers 404 for unknown paths and 405 with Allow for the wrong method', async () => {
    const h = harness();
    expect((await h.handle({ path: '/auth/unknown' })).statusCode).toBe(404);
    const wrong = await h.handle({ method: 'GET', path: '/auth/refresh' });
    expect(wrong.statusCode).toBe(405);
    expect(wrong.headers['allow']).toBe('POST');
    expect((await h.handle({ method: 'POST', path: '/auth/login' })).statusCode).toBe(405);
  });

  it('ignores a trailing slash', async () => {
    const h = harness();
    expect((await h.handle({ path: '/auth/login/' })).statusCode).toBe(302);
  });

  it('parses cookies the way the Lambda adapter does', () => {
    expect(parseCookieHeader(`${SESSION_COOKIE}=a; ${REFRESH_COOKIE}=b`)).toEqual({
      [SESSION_COOKIE]: 'a',
      [REFRESH_COOKIE]: 'b',
    });
  });
});
