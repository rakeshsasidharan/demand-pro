import { describe, expect, it } from 'vitest';
import { POOL_IDLE_TIMEOUT_MS, POOL_MAX_CONNECTIONS, readIamDatabaseConfig } from './iam_pool';

const VALID_ENV: NodeJS.ProcessEnv = {
  DB_HOST: 'demandpro-dev-aurora.cluster-abc.us-west-2.rds.amazonaws.com',
  DB_PORT: '5432',
  DB_NAME: 'demandpro',
  DB_USER: 'app_user',
  AWS_REGION: 'us-west-2',
};

describe('readIamDatabaseConfig', () => {
  it('reads the connection settings from the environment', () => {
    expect(readIamDatabaseConfig(VALID_ENV)).toEqual({
      host: VALID_ENV['DB_HOST'],
      port: 5432,
      database: 'demandpro',
      user: 'app_user',
      region: 'us-west-2',
    });
  });

  it.each(['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'AWS_REGION'])('requires %s', (name) => {
    const env = { ...VALID_ENV, [name]: undefined };
    expect(() => readIamDatabaseConfig(env)).toThrow(
      `Missing required environment variable ${name}`,
    );
    expect(() => readIamDatabaseConfig({ ...VALID_ENV, [name]: '' })).toThrow(name);
  });

  it.each(['abc', '0', '70000', '54.3'])('rejects the invalid port %s', (port) => {
    expect(() => readIamDatabaseConfig({ ...VALID_ENV, DB_PORT: port })).toThrow(/Invalid DB_PORT/);
  });
});

describe('pool limits (tech spec §15.2)', () => {
  it('keeps at most 2 connections and releases idle ones after 30 seconds', () => {
    expect(POOL_MAX_CONNECTIONS).toBe(2);
    expect(POOL_IDLE_TIMEOUT_MS).toBe(30_000);
  });
});
