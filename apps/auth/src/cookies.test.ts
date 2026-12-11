import { describe, expect, it } from 'vitest';
import { clearCookie, parseCookieHeader, serializeCookie } from './cookies';
import { deriveKey, signBlob, verifyBlob } from './encoding';

describe('cookies', () => {
  it('serialises HttpOnly Secure SameSite=Lax cookies', () => {
    expect(serializeCookie('__Host-dp_session', 'abc', { maxAgeSeconds: 300 })).toBe(
      '__Host-dp_session=abc; Path=/; Max-Age=300; HttpOnly; Secure; SameSite=Lax',
    );
    expect(
      serializeCookie('__Secure-dp_refresh', 'abc', { maxAgeSeconds: 10, path: '/auth' }),
    ).toContain('Path=/auth');
  });

  it('clears a cookie on the same path', () => {
    expect(clearCookie('__Secure-dp_refresh', '/auth')).toBe(
      '__Secure-dp_refresh=; Path=/auth; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    );
  });

  it('parses a Cookie header, keeping the first of duplicate names', () => {
    expect(parseCookieHeader('a=1; b=2=3; junk; a=9')).toEqual({ a: '1', b: '2=3' });
    expect(parseCookieHeader(undefined)).toEqual({});
  });
});

describe('signed blobs', () => {
  const key = deriveKey('secret', 'refresh');

  it('round-trips a payload', () => {
    expect(verifyBlob(signBlob({ sub: 'a' }, key), key)).toEqual({ sub: 'a' });
  });

  it('rejects tampering, another key and another purpose', () => {
    const blob = signBlob({ sub: 'a' }, key);
    const [body, mac] = blob.split('.') as [string, string];
    expect(verifyBlob(`${body}x.${mac}`, key)).toBeUndefined();
    expect(verifyBlob(blob, deriveKey('other', 'refresh'))).toBeUndefined();
    expect(verifyBlob(blob, deriveKey('secret', 'login-state'))).toBeUndefined();
    expect(verifyBlob('nodot', key)).toBeUndefined();
  });
});
