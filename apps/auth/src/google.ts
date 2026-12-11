import {
  createHash,
  createPublicKey,
  createVerify,
  randomBytes,
  type JsonWebKey,
} from 'node:crypto';
import { base64UrlDecode, base64UrlEncode } from './encoding';

export const GOOGLE_AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS: readonly string[] = ['https://accounts.google.com', 'accounts.google.com'];

export type FetchFunction = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function randomToken(bytes = 32): string {
  return base64UrlEncode(randomBytes(bytes));
}

/** A PKCE verifier and its S256 challenge (RFC 7636). */
export function createPkce(): Pkce {
  const verifier = randomToken(32);
  return { verifier, challenge: base64UrlEncode(createHash('sha256').update(verifier).digest()) };
}

export function buildAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const url = new URL(GOOGLE_AUTHORIZATION_ENDPOINT);
  url.search = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: input.state,
    nonce: input.nonce,
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

/** Exchanges an authorization code for an ID token. */
export async function exchangeCodeForIdToken(
  fetchFn: FetchFunction,
  input: { client: GoogleClient; code: string; codeVerifier: string; redirectUri: string },
): Promise<string> {
  const response = await fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: input.client.clientId,
      client_secret: input.client.clientSecret,
      code: input.code,
      code_verifier: input.codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: input.redirectUri,
    }).toString(),
  });
  if (!response.ok) throw new Error(`Google token endpoint answered ${response.status}`);
  const body = (await response.json()) as { id_token?: unknown };
  if (typeof body.id_token !== 'string' || body.id_token === '') {
    throw new Error('Google token response has no id_token');
  }
  return body.id_token;
}

export interface VerifiedIdentity {
  email: string;
}

export class IdTokenError extends Error {}

interface Jwk extends JsonWebKey {
  kid?: string;
}

/** Validates Google ID tokens against Google's published signing keys. */
export class GoogleIdTokenVerifier {
  private keys = new Map<string, Jwk>();
  private fetchedAt = 0;
  private static readonly KEY_TTL_MS = 60 * 60 * 1000;
  private static readonly MIN_REFETCH_MS = 60 * 1000;

  public constructor(
    private readonly options: {
      fetchFn: FetchFunction;
      clientId: string;
      now?: () => number;
      jwksUri?: string;
    },
  ) {}

  /**
   * Checks signature (RS256 against the JWKS), `iss`, `aud`, `exp`, `nonce` and
   * `email_verified`. Throws {@link IdTokenError} for anything wrong with the token.
   */
  public async verify(idToken: string, expectedNonce: string): Promise<VerifiedIdentity> {
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new IdTokenError('malformed ID token');
    const [header, payload, signature] = parts as [string, string, string];
    let parsedHeader: { alg?: unknown; kid?: unknown };
    let claims: Record<string, unknown>;
    try {
      parsedHeader = JSON.parse(base64UrlDecode(header).toString('utf8')) as typeof parsedHeader;
      claims = JSON.parse(base64UrlDecode(payload).toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new IdTokenError('malformed ID token');
    }
    if (parsedHeader.alg !== 'RS256' || typeof parsedHeader.kid !== 'string') {
      throw new IdTokenError('unsupported ID token algorithm');
    }
    const jwk = await this.keyFor(parsedHeader.kid);
    if (jwk === undefined) throw new IdTokenError('unknown signing key');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    if (
      !verifier.verify(createPublicKey({ key: jwk, format: 'jwk' }), base64UrlDecode(signature))
    ) {
      throw new IdTokenError('invalid ID token signature');
    }

    const nowSeconds = (this.options.now ?? Date.now)() / 1000;
    if (typeof claims['iss'] !== 'string' || !GOOGLE_ISSUERS.includes(claims['iss'])) {
      throw new IdTokenError('unexpected issuer');
    }
    const audience = claims['aud'];
    const audiences = Array.isArray(audience) ? audience : [audience];
    if (!audiences.includes(this.options.clientId)) throw new IdTokenError('unexpected audience');
    if (typeof claims['exp'] !== 'number' || claims['exp'] <= nowSeconds) {
      throw new IdTokenError('ID token expired');
    }
    if (claims['nonce'] !== expectedNonce) throw new IdTokenError('nonce mismatch');
    const verified = claims['email_verified'];
    if (verified !== true && verified !== 'true') throw new IdTokenError('email not verified');
    const email = claims['email'];
    if (typeof email !== 'string' || email.trim() === '') throw new IdTokenError('no email claim');
    return { email: email.trim().toLowerCase() };
  }

  private async keyFor(kid: string): Promise<Jwk | undefined> {
    const now = (this.options.now ?? Date.now)();
    const stale = now - this.fetchedAt >= GoogleIdTokenVerifier.KEY_TTL_MS;
    const missing =
      !this.keys.has(kid) && now - this.fetchedAt >= GoogleIdTokenVerifier.MIN_REFETCH_MS;
    if (stale || missing) {
      const response = await this.options.fetchFn(this.options.jwksUri ?? GOOGLE_JWKS_URI);
      if (!response.ok) throw new Error(`Google JWKS endpoint answered ${response.status}`);
      const body = (await response.json()) as { keys?: Jwk[] };
      this.keys = new Map(
        (body.keys ?? []).flatMap((key) =>
          key.kid === undefined ? [] : [[key.kid, key] as const],
        ),
      );
      this.fetchedAt = now;
    }
    return this.keys.get(kid);
  }
}
