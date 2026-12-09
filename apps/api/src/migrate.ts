import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { createIamPool, readIamDatabaseConfig } from './db/iam_pool';

export interface MigrationResult {
  readonly status: 'ok';
  /** Migrations recorded in the database after the run. */
  readonly appliedTotal: number;
  /** Migrations this run applied. Zero is a successful no-op. */
  readonly appliedNow: number;
}

async function countApplied(pool: pg.Pool): Promise<number> {
  const exists = await pool.query<{ present: boolean }>(
    `SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`,
  );
  if (exists.rows[0]?.present !== true) {
    return 0;
  }
  const result = await pool.query<{ total: string }>(
    'SELECT count(*) AS total FROM drizzle.__drizzle_migrations',
  );
  return Number(result.rows[0]?.total ?? 0);
}

/**
 * Applies every migration in `migrationsFolder` that the database has not recorded yet.
 * With no migrations the run is a successful no-op, which is the state until #11 adds the
 * schema. Safe to re-run: applied migrations are skipped.
 */
export async function runMigrations(
  pool: pg.Pool,
  migrationsFolder: string,
): Promise<MigrationResult> {
  const before = await countApplied(pool);
  await migrate(drizzle(pool), { migrationsFolder });
  const after = await countApplied(pool);
  return { status: 'ok', appliedTotal: after, appliedNow: after - before };
}

/** Entry point of the `migrate` Lambda, invoked by the deploy pipeline before the alias shift. */
export async function handler(): Promise<MigrationResult> {
  const pool = createIamPool(
    readIamDatabaseConfig(),
    new URL('./rds_global_bundle.pem', import.meta.url),
  );
  try {
    const result = await runMigrations(
      pool,
      fileURLToPath(new URL('./migrations', import.meta.url)),
    );
    console.log(JSON.stringify({ message: 'migrations complete', ...result }));
    return result;
  } finally {
    await pool.end();
  }
}
