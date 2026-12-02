import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from './migrate';

/**
 * Runs the real drizzle migrator against PostgreSQL. Set DEMANDPRO_TEST_DATABASE_URL, for
 * example postgres://demandpro:demandpro_local@127.0.0.1:5433/demandpro after `pnpm db:up`.
 * The test works in its own schema-scoped objects and drops them afterwards.
 */
const databaseUrl = process.env['DEMANDPRO_TEST_DATABASE_URL'];

const REAL_MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));

function writeMigrations(statements: string[]): string {
  const folder = mkdtempSync(join(tmpdir(), 'demandpro-migrations-'));
  mkdirSync(join(folder, 'meta'));
  const entries = statements.map((_, idx) => ({
    idx,
    version: '7',
    when: 1_700_000_000_000 + idx,
    tag: `000${idx}_step`,
    breakpoints: true,
  }));
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'postgresql', entries }),
  );
  statements.forEach((sql, idx) => writeFileSync(join(folder, `000${idx}_step.sql`), sql));
  return folder;
}

describe.skipIf(databaseUrl === undefined)('runMigrations against PostgreSQL', () => {
  let pool: pg.Pool;

  const reset = async (): Promise<void> => {
    await pool.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await pool.query('DROP TABLE IF EXISTS migration_probe_a, migration_probe_b');
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl });
    await reset();
  });

  afterAll(async () => {
    await reset();
    await pool.end();
  });

  it('applies zero migrations as a successful no-op with the committed migrations folder', async () => {
    await reset();
    await expect(runMigrations(pool, REAL_MIGRATIONS)).resolves.toEqual({
      status: 'ok',
      appliedTotal: 0,
      appliedNow: 0,
    });
    await expect(runMigrations(pool, REAL_MIGRATIONS)).resolves.toMatchObject({ appliedNow: 0 });
  });

  it('applies new migrations once and skips them on re-run', async () => {
    await reset();
    const folder = writeMigrations([
      'CREATE TABLE migration_probe_a (id integer PRIMARY KEY);',
      'CREATE TABLE migration_probe_b (id integer PRIMARY KEY);',
    ]);
    await expect(runMigrations(pool, folder)).resolves.toEqual({
      status: 'ok',
      appliedTotal: 2,
      appliedNow: 2,
    });
    await expect(runMigrations(pool, folder)).resolves.toEqual({
      status: 'ok',
      appliedTotal: 2,
      appliedNow: 0,
    });
    await pool.query('INSERT INTO migration_probe_b (id) VALUES (1)');
  });

  it('rolls back and reports a failing migration', async () => {
    await reset();
    const folder = writeMigrations(['SELECT * FROM table_that_does_not_exist;']);
    await expect(runMigrations(pool, folder)).rejects.toThrow();
    const result = await pool.query<{ total: string }>(
      'SELECT count(*) AS total FROM drizzle.__drizzle_migrations',
    );
    expect(result.rows[0]?.total).toBe('0');
  });
});
