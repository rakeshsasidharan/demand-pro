import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { base64UrlEncode } from './encoding';
import type { FetchFunction } from './google';

export const CLIENT_ID = 'client-123.apps.googleusercontent.com';
export const APP_ORIGIN = 'https://demandpro.example.dev';

export function createSessionKeyPair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/** A stand-in for Google's OIDC endpoints: JWKS, token exchange and ID-token signing. */
export class MockGoogle {
  public readonly kid = 'test-key-1';
  public tokenRequests: URLSearchParams[] = [];
  public jwksRequests = 0;
  /** Claims merged into the next ID token; `null` removes a claim. */
  public claimOverrides: Record<string, unknown> = {};
  public email = 'planner@example.com';
  public tokenStatus = 200;
  private readonly privateKey: KeyObject;
  private readonly jwk: Record<string, unknown>;
  private lastNonce = '';

  public constructor(private readonly now: () => number = Date.now) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.privateKey = privateKey;
    this.jwk = { ...publicKey.export({ format: 'jwk' }), kid: this.kid, alg: 'RS256', use: 'sig' };
  }

  public signIdToken(
    claims: Record<string, unknown>,
    header: Record<string, unknown> = {},
  ): string {
    const encodedHeader = base64UrlEncode(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: this.kid, ...header }),
    );
    const body = base64UrlEncode(JSON.stringify(claims));
    const signer = createSign('RSA-SHA256');
    signer.update(`${encodedHeader}.${body}`);
    return `${encodedHeader}.${body}.${base64UrlEncode(signer.sign(this.privateKey))}`;
  }

  public claims(nonce: string): Record<string, unknown> {
    const claims: Record<string, unknown> = {
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      exp: Math.floor(this.now() / 1000) + 3600,
      nonce,
      email: this.email,
      email_verified: true,
      ...this.claimOverrides,
    };
    for (const [key, value] of Object.entries(this.claimOverrides)) {
      if (value === null) delete claims[key];
    }
    return claims;
  }

  public readonly fetch: FetchFunction = (input, init) => {
    if (input.includes('/certs')) {
      this.jwksRequests++;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ keys: [this.jwk] }),
      });
    }
    const params = new URLSearchParams(init?.body ?? '');
    this.tokenRequests.push(params);
    if (this.tokenStatus !== 200) {
      return Promise.resolve({
        ok: false,
        status: this.tokenStatus,
        json: () => Promise.resolve({}),
      });
    }
    // The nonce was sent to Google in the authorization request; tests set it first.
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id_token: this.signIdToken(this.claims(this.lastNonce)) }),
    });
  };

  public expectNonce(nonce: string): void {
    this.lastNonce = nonce;
  }
}
