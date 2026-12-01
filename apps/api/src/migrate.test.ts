import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const migrateMock = vi.hoisted(() => vi.fn());
vi.mock('drizzle-orm/node-postgres/migrator', () => ({ migrate: migrateMock }));
vi.mock('drizzle-orm/node-postgres', () => ({ drizzle: (pool: unknown) => ({ pool }) }));

import { runMigrations } from './migrate';

/** A pool whose migration table holds `appliedRows`, growing by `added` once migrate runs. */
function fakePool(options: { tableExists: boolean; appliedRows: number; added: number }): pg.Pool {
  let rows = options.appliedRows;
  let exists = options.tableExists;
  migrateMock.mockImplementation(async () => {
    exists = true;
    rows += options.added;
  });
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('to_regclass')) {
        return { rows: [{ present: exists }] };
      }
      return { rows: [{ total: String(rows) }] };
    }),
  } as unknown as pg.Pool;
}

beforeEach(() => {
  migrateMock.mockReset();
});

describe('runMigrations', () => {
  it('treats zero migrations on a fresh database as a successful no-op', async () => {
    const pool = fakePool({ tableExists: false, appliedRows: 0, added: 0 });
    await expect(runMigrations(pool, '/migrations')).resolves.toEqual({
      status: 'ok',
      appliedTotal: 0,
      appliedNow: 0,
    });
    expect(migrateMock).toHaveBeenCalledTimes(1);
    expect(migrateMock).toHaveBeenCalledWith(expect.anything(), {
      migrationsFolder: '/migrations',
    });
  });

  it('reports the migrations this run applied', async () => {
    const pool = fakePool({ tableExists: true, appliedRows: 2, added: 3 });
    await expect(runMigrations(pool, '/migrations')).resolves.toEqual({
      status: 'ok',
      appliedTotal: 5,
      appliedNow: 3,
    });
  });

  it('is idempotent: re-running with everything applied changes nothing', async () => {
    const pool = fakePool({ tableExists: true, appliedRows: 4, added: 0 });
    await expect(runMigrations(pool, '/migrations')).resolves.toMatchObject({
      appliedTotal: 4,
      appliedNow: 0,
    });
  });

  it('fails the run when a migration fails, so the pipeline stops before the alias shift', async () => {
    const pool = fakePool({ tableExists: true, appliedRows: 1, added: 0 });
    migrateMock.mockRejectedValueOnce(new Error('relation "x" already exists'));
    await expect(runMigrations(pool, '/migrations')).rejects.toThrow('relation "x" already exists');
  });
});
