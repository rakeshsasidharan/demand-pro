import { generateKeyPairSync } from 'node:crypto';
import { AccessListCache, EnvAccessListSource, type AccessListLogger } from './access_lists';
import { SecretsProvider, SsmAccessListSource } from './aws_sources';
import { loadAuthConfig } from './config';
import {
  GoogleIdTokenVerifier,
  exchangeCodeForIdToken,
  type FetchFunction,
  type GoogleClient,
  type VerifiedIdentity,
} from './google';
import { createAuthHandler, type AuthRequest, type AuthResponse } from './handler';

type Env = Readonly<Record<string, string | undefined>>;

function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new Error(`${name} is required`);
  return value;
}

/** One JSON line per event, with no cell values or tokens. */
export const consoleLogger: AccessListLogger = {
  info: (message, fields) => {
    process.stdout.write(`${JSON.stringify({ level: 'info', message, ...fields })}\n`);
  },
  error: (message, fields) => {
    process.stderr.write(`${JSON.stringify({ level: 'error', message, ...fields })}\n`);
  },
};

/**
 * Builds the auth handler from the environment (tech spec §14, §15.4): AWS-backed in
 * `session` mode, and a fixed dev identity in `AUTH_MODE=dev`, which is refused in production.
 */
export function createAuthHandlerFromEnv(
  env: Env,
  logger: AccessListLogger = consoleLogger,
  fetchFn: FetchFunction = fetch as unknown as FetchFunction,
): (request: AuthRequest) => Promise<AuthResponse> {
  const config = loadAuthConfig(env);

  if (config.mode === 'dev') {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const access = new AccessListCache(new EnvAccessListSource(env), { logger });
    return createAuthHandler({
      config,
      logger,
      signingKeyPem: () => Promise.resolve(pem),
      roleFor: (email) => access.roleFor(email),
      google: {
        client: () => Promise.reject(new Error('Google sign-in is not available in dev mode')),
        identify: () => Promise.reject(new Error('Google sign-in is not available in dev mode')),
      },
    });
  }

  const secrets = new SecretsProvider({
    googleSecretArn: requireEnv(env, 'GOOGLE_SECRET_ARN'),
    sessionKeySecretArn: requireEnv(env, 'SESSION_KEY_SECRET_ARN'),
  });
  const access = new AccessListCache(
    new SsmAccessListSource(requireEnv(env, 'ACCESS_PARAMETER_PATH')),
    { logger },
  );
  const verifiers = new Map<string, GoogleIdTokenVerifier>();
  return createAuthHandler({
    config,
    logger,
    signingKeyPem: () => secrets.sessionSigningKey(),
    roleFor: (email) => access.roleFor(email),
    google: {
      client: () => secrets.googleClient(),
      identify: async (input): Promise<VerifiedIdentity> => {
        const idToken = await exchangeCodeForIdToken(fetchFn, input);
        const client: GoogleClient = input.client;
        let verifier = verifiers.get(client.clientId);
        if (verifier === undefined) {
          verifier = new GoogleIdTokenVerifier({ fetchFn, clientId: client.clientId });
          verifiers.set(client.clientId, verifier);
        }
        return verifier.verify(idToken, input.nonce);
      },
    },
  });
}

export type { AuthRequest, AuthResponse } from './handler';
