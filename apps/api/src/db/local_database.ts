import pg from 'pg';

/**
 * The local development database from docker-compose.yml. These credentials are for local use
 * only; the deployed Lambdas connect through IAM authentication (iam_pool.ts).
 */
export const LOCAL_DATABASE_URL = 'postgres://demandpro:demandpro_local@127.0.0.1:5433/demandpro';

export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env['DATABASE_URL'];
  return url !== undefined && url !== '' ? url : LOCAL_DATABASE_URL;
}

export function createLocalPool(url: string = databaseUrl()): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 2 });
}
