import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { base64UrlEncode } from './encoding';
import {
  GoogleIdTokenVerifier,
  IdTokenError,
  buildAuthorizationUrl,
  createPkce,
  exchangeCodeForIdToken,
} from './google';
import { CLIENT_ID, MockGoogle } from './test_support';

describe('PKCE and the authorization URL', () => {
  it('uses an S256 challenge of the verifier', () => {
    const pkce = createPkce();
    expect(pkce.challenge).toBe(
      base64UrlEncode(createHash('sha256').update(pkce.verifier).digest()),
    );
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(43);
    expect(createPkce().verifier).not.toBe(pkce.verifier);
  });

  it('asks for the code flow with openid email profile', () => {
    const url = new URL(
      buildAuthorizationUrl({
        clientId: CLIENT_ID,
        redirectUri: 'https://x.dev/auth/callback',
        state: 's',
        nonce: 'n',
        codeChallenge: 'c',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: 'https://x.dev/auth/callback',
      response_type: 'code',
      scope: 'openid email profile',
      state: 's',
      nonce: 'n',
      code_challenge: 'c',
      code_challenge_method: 'S256',
    });
  });
});

describe('exchangeCodeForIdToken', () => {
  it('posts the code and PKCE verifier and returns the id_token', async () => {
    const google = new MockGoogle();
    google.expectNonce('n1');
    const token = await exchangeCodeForIdToken(google.fetch, {
      client: { clientId: CLIENT_ID, clientSecret: 'shh' },
      code: 'code-1',
      codeVerifier: 'verifier-1',
      redirectUri: 'https://x.dev/auth/callback',
    });
    expect(token.split('.')).toHaveLength(3);
    expect(Object.fromEntries(google.tokenRequests[0] as URLSearchParams)).toMatchObject({
      code: 'code-1',
      code_verifier: 'verifier-1',
      client_secret: 'shh',
      grant_type: 'authorization_code',
    });
  });

  it('fails when Google rejects the code', async () => {
    const google = new MockGoogle();
    google.tokenStatus = 400;
    await expect(
      exchangeCodeForIdToken(google.fetch, {
        client: { clientId: CLIENT_ID, clientSecret: 's' },
        code: 'bad',
        codeVerifier: 'v',
        redirectUri: 'r',
      }),
    ).rejects.toThrow(/400/);
  });
});

describe('GoogleIdTokenVerifier', () => {
  const NOW = Date.UTC(2026, 0, 1);
  const setup = () => {
    const google = new MockGoogle(() => NOW);
    const verifier = new GoogleIdTokenVerifier({
      fetchFn: google.fetch,
      clientId: CLIENT_ID,
      now: () => NOW,
    });
    return { google, verifier };
  };

  it('accepts a valid token and normalises the email', async () => {
    const { google, verifier } = setup();
    google.email = ' Planner@Example.COM ';
    expect(await verifier.verify(google.signIdToken(google.claims('n')), 'n')).toEqual({
      email: 'planner@example.com',
    });
  });

  it('caches the signing keys', async () => {
    const { google, verifier } = setup();
    await verifier.verify(google.signIdToken(google.claims('n')), 'n');
    await verifier.verify(google.signIdToken(google.claims('n')), 'n');
    expect(google.jwksRequests).toBe(1);
  });

  const rejected: [string, Record<string, unknown>, RegExp][] = [
    ['wrong issuer', { iss: 'https://evil.example' }, /issuer/],
    ['wrong audience', { aud: 'someone-else' }, /audience/],
    ['expired token', { exp: NOW / 1000 - 1 }, /expired/],
    ['missing expiry', { exp: null }, /expired/],
    ['wrong nonce', { nonce: 'other' }, /nonce/],
    ['unverified email', { email_verified: false }, /verified/],
    ['missing email_verified', { email_verified: null }, /verified/],
    ['missing email', { email: null }, /email/],
  ];
  it.each(rejected)('rejects %s', async (_name, overrides, message) => {
    const { google, verifier } = setup();
    google.claimOverrides = overrides;
    await expect(verifier.verify(google.signIdToken(google.claims('n')), 'n')).rejects.toThrow(
      message,
    );
  });

  it('accepts email_verified as the string "true" and an audience list', async () => {
    const { google, verifier } = setup();
    google.claimOverrides = { email_verified: 'true', aud: ['other', CLIENT_ID] };
    await expect(
      verifier.verify(google.signIdToken(google.claims('n')), 'n'),
    ).resolves.toBeDefined();
  });

  it('rejects a token signed by another key', async () => {
    const { google, verifier } = setup();
    const forger = new MockGoogle(() => NOW);
    await expect(verifier.verify(forger.signIdToken(google.claims('n')), 'n')).rejects.toThrow(
      /signature/,
    );
  });

  it('rejects other algorithms, unknown keys and malformed tokens', async () => {
    const { google, verifier } = setup();
    const claims = google.claims('n');
    await expect(verifier.verify(google.signIdToken(claims, { alg: 'none' }), 'n')).rejects.toThrow(
      /algorithm/,
    );
    await expect(
      verifier.verify(google.signIdToken(claims, { kid: 'unknown' }), 'n'),
    ).rejects.toThrow(/unknown signing key/);
    await expect(verifier.verify('a.b', 'n')).rejects.toBeInstanceOf(IdTokenError);
    await expect(verifier.verify('a.b.c', 'n')).rejects.toBeInstanceOf(IdTokenError);
  });
});
