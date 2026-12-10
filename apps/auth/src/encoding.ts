import { createHmac, timingSafeEqual } from 'node:crypto';

export function base64UrlEncode(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

export function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value, 'base64url');
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Derives a purpose-specific HMAC key from the session signing key, so a token made
 * for one purpose (refresh, login state) can never be replayed as another.
 */
export function deriveKey(secret: string, purpose: string): Buffer {
  return createHmac('sha256', secret).update(`demandpro:${purpose}`).digest();
}

/** `<payload>.<mac>`: a JSON payload with an HMAC-SHA256 tag, both base64url. */
export function signBlob(payload: unknown, key: Buffer): string {
  const body = base64UrlEncode(JSON.stringify(payload));
  const mac = base64UrlEncode(createHmac('sha256', key).update(body).digest());
  return `${body}.${mac}`;
}

/** Returns the payload when the tag matches, otherwise `undefined`. */
export function verifyBlob(blob: string, key: Buffer): unknown {
  const parts = blob.split('.');
  if (parts.length !== 2) return undefined;
  const [body, mac] = parts as [string, string];
  const expected = base64UrlEncode(createHmac('sha256', key).update(body).digest());
  if (!safeEqual(mac, expected)) return undefined;
  try {
    return JSON.parse(base64UrlDecode(body).toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}
