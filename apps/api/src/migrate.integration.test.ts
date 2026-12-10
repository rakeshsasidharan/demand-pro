import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, MIGRATIONS_FOLDER } from './db/test_database';
import { runMigrations } from './migrate';

/**
 * Runs the real drizzle migrator against PostgreSQL in a database of its own (see
 * db/test_database.ts): DEMANDPRO_TEST_DATABASE_URL, a Testcontainers postgres:16, or a skip.
 */
const database = await createTestDatabase({ migrate: false });

const REAL_MIGRATIONS = MIGRATIONS_FOLDER;
const JOURNAL = JSON.parse(
  readFileSync(join(REAL_MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
) as {
  entries: unknown[];
};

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

describe.skipIf(database === undefined)('runMigrations against PostgreSQL', () => {
  let pool: pg.Pool;

  const reset = async (): Promise<void> => {
    await pool.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await pool.query('DROP TABLE IF EXISTS migration_probe_a, migration_probe_b');
  };

  beforeAll(async () => {
    pool = database!.pool;
    await reset();
  });

  afterAll(async () => {
    await database!.drop();
  });

  it('applies the committed migrations to an empty database and skips them on re-run', async () => {
    const expected = JOURNAL.entries.length;
    expect(expected).toBeGreaterThan(0);
    await expect(runMigrations(pool, REAL_MIGRATIONS)).resolves.toEqual({
      status: 'ok',
      appliedTotal: expected,
      appliedNow: expected,
    });
    await expect(runMigrations(pool, REAL_MIGRATIONS)).resolves.toEqual({
      status: 'ok',
      appliedTotal: expected,
      appliedNow: 0,
    });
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
