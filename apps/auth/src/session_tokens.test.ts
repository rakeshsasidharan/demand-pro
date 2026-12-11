import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { base64UrlEncode } from './encoding';
import {
  SESSION_TTL_SECONDS,
  derivePublicKeyPem,
  signSessionToken,
  verifySessionToken,
} from './session_tokens';
import { createSessionKeyPair } from './test_support';

const { privatePem, publicPem } = createSessionKeyPair();
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

describe('session tokens', () => {
  it('round-trips the email and role', () => {
    const token = signSessionToken(privatePem, { email: 'a@example.com', role: 'admin' }, NOW);
    const result = verifySessionToken(token, publicPem, NOW + 1000);
    expect(result).toEqual({
      ok: true,
      claims: {
        sub: 'a@example.com',
        role: 'admin',
        iat: NOW / 1000,
        exp: NOW / 1000 + SESSION_TTL_SECONDS,
      },
    });
  });

  it('lasts five minutes', () => {
    const token = signSessionToken(privatePem, { email: 'a@example.com', role: 'planner' }, NOW);
    expect(verifySessionToken(token, publicPem, NOW + 299_000).ok).toBe(true);
    expect(verifySessionToken(token, publicPem, NOW + 300_000)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('rejects a token signed with another key', () => {
    const other = createSessionKeyPair();
    const token = signSessionToken(
      other.privatePem,
      { email: 'a@example.com', role: 'admin' },
      NOW,
    );
    expect(verifySessionToken(token, publicPem, NOW)).toEqual({ ok: false, reason: 'signature' });
  });

  it('rejects a tampered payload', () => {
    const token = signSessionToken(privatePem, { email: 'a@example.com', role: 'planner' }, NOW);
    const [header, , signature] = token.split('.') as [string, string, string];
    const forged = base64UrlEncode(
      JSON.stringify({
        sub: 'a@example.com',
        role: 'admin',
        iat: NOW / 1000,
        exp: NOW / 1000 + 300,
      }),
    );
    expect(verifySessionToken(`${header}.${forged}.${signature}`, publicPem, NOW).ok).toBe(false);
  });

  it('rejects alg none and other algorithms', () => {
    const payload = base64UrlEncode(
      JSON.stringify({ sub: 'a@example.com', role: 'admin', iat: 0, exp: 9_999_999_999 }),
    );
    const none = `${base64UrlEncode(JSON.stringify({ alg: 'none' }))}.${payload}.`;
    expect(verifySessionToken(none, publicPem, NOW)).toEqual({ ok: false, reason: 'malformed' });
    const hs = `${base64UrlEncode(JSON.stringify({ alg: 'HS256' }))}.${payload}.${base64UrlEncode('x')}`;
    expect(verifySessionToken(hs, publicPem, NOW)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects malformed tokens', () => {
    for (const token of ['', 'a.b', 'a.b.c.d', 'x.y.z']) {
      expect(verifySessionToken(token, publicPem, NOW).ok).toBe(false);
    }
  });

  it('rejects a token with a role outside planner and admin', () => {
    const header = base64UrlEncode(JSON.stringify({ alg: 'ES256', typ: 'JWT' }));
    const body = base64UrlEncode(
      JSON.stringify({ sub: 'a@example.com', role: 'root', iat: 0, exp: 9_999_999_999 }),
    );
    // Signed by the real key, so only the claim check can reject it.
    const signature = base64UrlEncode(
      sign('sha256', Buffer.from(`${header}.${body}`), {
        key: privatePem,
        dsaEncoding: 'ieee-p1363',
      }),
    );
    expect(verifySessionToken(`${header}.${body}.${signature}`, publicPem, NOW)).toEqual({
      ok: false,
      reason: 'claims',
    });
  });

  it('derives the public key of a private key', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const token = signSessionToken(pem, { email: 'a@example.com', role: 'planner' }, NOW);
    expect(verifySessionToken(token, derivePublicKeyPem(pem), NOW).ok).toBe(true);
  });
});
