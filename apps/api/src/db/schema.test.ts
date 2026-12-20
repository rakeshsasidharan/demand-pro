import { MAX_DIMENSION_LEVELS } from '@demandpro/domain';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as schema from './schema';
import { MAX_LEVELS_PER_DIMENSION } from './schema';
import { databaseUrl, LOCAL_DATABASE_URL } from './local_database';
import { MIGRATIONS_FOLDER } from './test_database';

const tables: PgTable[] = [];
for (const value of Object.values(schema)) {
  if (is(value, PgTable)) {
    tables.push(value);
  }
}

describe('schema definition', () => {
  it('has the tables of tech spec §4.3', () => {
    expect(tables.map((table) => getTableConfig(table).name).sort()).toEqual([
      'cell_hold',
      'cube',
      'cube_dimension',
      'dimension',
      'dimension_level',
      'edit_operation',
      'import_job',
      'intersection',
      'measure',
      'member',
      'model_change',
      'model_version',
      'override_reason',
      'planning_value',
      'scenario',
      'scenario_version',
      'time_configuration',
      'worksheet',
    ]);
  });

  it('allows as many levels as the domain contract', () => {
    expect(MAX_LEVELS_PER_DIMENSION).toBe(MAX_DIMENSION_LEVELS);
  });

  it('is fully described by the committed migrations (run `pnpm --filter @demandpro/api db:generate` after a schema change)', () => {
    const sql = [
      '0000_schema.sql',
      '0002_model_change_log.sql',
      '0004_override_measures.sql',
      '0005_cell_holds.sql',
    ]
      .map((file) => readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8'))
      .join('\n');
    const created = [...sql.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map((match) => match[1]).sort();
    expect(created).toEqual(tables.map((table) => getTableConfig(table).name).sort());
  });

  it('lists every migration in the journal and no stray SQL files', () => {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as {
      entries: Array<{ tag: string }>;
    };
    expect(journal.entries.map((entry) => entry.tag)).toEqual([
      '0000_schema',
      '0001_integrity_triggers',
      '0002_model_change_log',
      '0003_import_job_params',
      '0004_override_measures',
      '0005_cell_holds',
      '0006_deferrable_level_depth',
    ]);
    for (const entry of journal.entries) {
      expect(() => readFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8')).not.toThrow();
    }
  });

  it('puts the triggers in a hand-written migration that raises check violations', () => {
    const sql = readFileSync(join(MIGRATIONS_FOLDER, '0001_integrity_triggers.sql'), 'utf8');
    for (const trigger of [
      'member_before_write',
      'member_after_write',
      'member_before_delete',
      'intersection_before_write',
      'cube_dimension_before_write',
      'worksheet_before_write',
      'scenario_after_insert',
    ]) {
      expect(sql).toContain(`CREATE TRIGGER ${trigger}`);
    }
    expect(sql).toContain("ERRCODE = 'check_violation'");
  });
});

describe('local database settings', () => {
  it('defaults to the docker-compose database', () => {
    expect(databaseUrl({})).toBe(LOCAL_DATABASE_URL);
    expect(LOCAL_DATABASE_URL).toBe(
      'postgres://demandpro:demandpro_local@127.0.0.1:5433/demandpro',
    );
  });

  it('uses DATABASE_URL when set and ignores an empty one', () => {
    expect(databaseUrl({ DATABASE_URL: 'postgres://u:p@db:5432/x' })).toBe(
      'postgres://u:p@db:5432/x',
    );
    expect(databaseUrl({ DATABASE_URL: '' })).toBe(LOCAL_DATABASE_URL);
  });
});
