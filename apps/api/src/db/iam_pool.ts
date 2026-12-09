import { Signer } from '@aws-sdk/rds-signer';
import { readFileSync } from 'node:fs';
import pg from 'pg';

export interface IamDatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly region: string;
}

/** Pool limits from tech spec §15.2: idle Lambdas release connections so Aurora can pause. */
export const POOL_MAX_CONNECTIONS = 2;
export const POOL_IDLE_TIMEOUT_MS = 30_000;

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

export function readIamDatabaseConfig(env: NodeJS.ProcessEnv = process.env): IamDatabaseConfig {
  const rawPort = requireEnv(env, 'DB_PORT');
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid DB_PORT "${rawPort}": expected an integer between 1 and 65535`);
  }
  return {
    host: requireEnv(env, 'DB_HOST'),
    port,
    database: requireEnv(env, 'DB_NAME'),
    user: requireEnv(env, 'DB_USER'),
    region: requireEnv(env, 'AWS_REGION'),
  };
}

/**
 * Creates a `pg` pool that authenticates with a short-lived IAM token. The token is signed
 * locally with the function's credentials, so no AWS API call is needed (tech spec §15.1).
 * Connections require TLS and verify the server against the bundled RDS CA certificates.
 */
export function createIamPool(config: IamDatabaseConfig, caBundlePath: URL): pg.Pool {
  const signer = new Signer({
    hostname: config.host,
    port: config.port,
    username: config.user,
    region: config.region,
  });
  return new pg.Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: () => signer.getAuthToken(),
    ssl: { ca: readFileSync(caBundlePath, 'utf8'), rejectUnauthorized: true },
    max: POOL_MAX_CONNECTIONS,
    idleTimeoutMillis: POOL_IDLE_TIMEOUT_MS,
  });
}
