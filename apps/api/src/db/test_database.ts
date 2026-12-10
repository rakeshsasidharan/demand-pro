import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runMigrations } from '../migrate';

/** The migrations the migrate Lambda bundles and `pnpm db:migrate` applies. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

export interface TestDatabase {
  readonly pool: pg.Pool;
  readonly url: string;
  /** Closes the pool and drops the database (and the container, if one was started). */
  drop(): Promise<void>;
}

interface Server {
  readonly adminUrl: string;
  stop(): Promise<void>;
}

/**
 * Finds a PostgreSQL server for integration tests. DEMANDPRO_TEST_DATABASE_URL wins (CI and
 * `pnpm db:up`, for example postgres://demandpro:demandpro_local@127.0.0.1:5433/demandpro);
 * otherwise a throwaway postgres:16-alpine container is started with Testcontainers. Returns
 * undefined when neither is available, so the tests skip instead of failing on a laptop
 * without Docker.
 */
async function findServer(): Promise<Server | undefined> {
  const configured = process.env['DEMANDPRO_TEST_DATABASE_URL'];
  if (configured !== undefined && configured !== '') {
    return { adminUrl: configured, stop: () => Promise.resolve() };
  }
  try {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    const container = await new PostgreSqlContainer('postgres:16-alpine').start();
    return {
      adminUrl: container.getConnectionUri(),
      stop: () => container.stop().then(() => undefined),
    };
  } catch {
    return undefined;
  }
}

/**
 * Creates an empty database of its own on the test server, so test files can run in parallel
 * and never see each other's tables. Pass `migrate: false` to start before any migration.
 */
export async function createTestDatabase(
  options: { migrate?: boolean } = {},
): Promise<TestDatabase | undefined> {
  const server = await findServer();
  if (server === undefined) {
    return undefined;
  }
  const name = `demandpro_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: server.adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(server.adminUrl);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  if (options.migrate !== false) {
    await runMigrations(pool, MIGRATIONS_FOLDER);
  }
  return {
    pool,
    url: url.toString(),
    async drop() {
      await pool.end();
      const cleanup = new pg.Client({ connectionString: server.adminUrl });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
      await server.stop();
    },
  };
}
