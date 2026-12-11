import { createPublicKey, sign, verify } from 'node:crypto';
import { base64UrlDecode, base64UrlEncode } from './encoding';

export type Role = 'planner' | 'admin';

export const SESSION_COOKIE = '__Host-dp_session';
export const REFRESH_COOKIE = '__Secure-dp_refresh';
export const SESSION_TTL_SECONDS = 5 * 60;
export const REFRESH_TTL_SECONDS = 8 * 60 * 60;

export interface SessionClaims {
  /** The user's email, lower-case. */
  sub: string;
  role: Role;
  iat: number;
  exp: number;
}

export type SessionVerification =
  | { ok: true; claims: SessionClaims }
  | { ok: false; reason: 'malformed' | 'signature' | 'expired' | 'claims' };

const HEADER = base64UrlEncode(JSON.stringify({ alg: 'ES256', typ: 'JWT' }));

/** Signs a 5-minute ES256 session JWT (tech spec §15.4). */
export function signSessionToken(
  privateKeyPem: string,
  user: { email: string; role: Role },
  nowMs: number = Date.now(),
): string {
  const iat = Math.floor(nowMs / 1000);
  const claims: SessionClaims = {
    sub: user.email,
    role: user.role,
    iat,
    exp: iat + SESSION_TTL_SECONDS,
  };
  const signingInput = `${HEADER}.${base64UrlEncode(JSON.stringify(claims))}`;
  // JWT ES256 signatures are the raw r||s pair, not DER.
  const signature = sign('sha256', Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Verifies a session JWT with the public key. Only ES256 is accepted, so `alg: none` and
 * algorithm-confusion tokens are rejected.
 */
export function verifySessionToken(
  token: string,
  publicKeyPem: string,
  nowMs: number = Date.now(),
): SessionVerification {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [header, payload, signature] = parts as [string, string, string];
  let parsedHeader: unknown;
  let parsedPayload: unknown;
  try {
    parsedHeader = JSON.parse(base64UrlDecode(header).toString('utf8'));
    parsedPayload = JSON.parse(base64UrlDecode(payload).toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (
    typeof parsedHeader !== 'object' ||
    parsedHeader === null ||
    (parsedHeader as { alg?: unknown }).alg !== 'ES256'
  ) {
    return { ok: false, reason: 'malformed' };
  }
  let valid: boolean;
  try {
    valid = verify(
      'sha256',
      Buffer.from(`${header}.${payload}`),
      { key: publicKeyPem, dsaEncoding: 'ieee-p1363' },
      base64UrlDecode(signature),
    );
  } catch {
    return { ok: false, reason: 'signature' };
  }
  if (!valid) return { ok: false, reason: 'signature' };

  const claims = parsedPayload as Partial<SessionClaims> | null;
  if (
    claims === null ||
    typeof claims.sub !== 'string' ||
    claims.sub === '' ||
    (claims.role !== 'planner' && claims.role !== 'admin') ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number'
  ) {
    return { ok: false, reason: 'claims' };
  }
  if (claims.exp * 1000 <= nowMs) return { ok: false, reason: 'expired' };
  return {
    ok: true,
    claims: { sub: claims.sub, role: claims.role, iat: claims.iat, exp: claims.exp },
  };
}

/** The public half of a session signing key, for the API's `SESSION_PUBLIC_KEY`. */
export function derivePublicKeyPem(privateKeyPem: string): string {
  return createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString();
}
