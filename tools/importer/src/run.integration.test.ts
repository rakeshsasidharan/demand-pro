import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadFixtureModel } from '../../../apps/api/src/import/fixture_model';
import { createTestDatabase } from '../../../apps/api/src/db/test_database';
import { ImportService } from '@demandpro/api/import';
import { execute, parseCommand } from './run';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const FIXTURE = fileURLToPath(new URL('../../datagen/fixtures/small/', import.meta.url));
const database = await createTestDatabase();

describe.skipIf(database === undefined)('importer CLI commands', () => {
  afterAll(async () => {
    await database!.drop();
  });

  it('imports a whole datagen fixture, then reports a bad file without saving it', async () => {
    await loadFixtureModel(database!.pool, FIXTURE);
    const service = new ImportService(database!.pool);
    const result = await execute(parseCommand(['fixture', FIXTURE]), service);
    expect(result.ok).toBe(true);
    expect(result.output.map((line) => line.split(' ')[0])).toEqual([
      'members:',
      'intersections',
      'values',
      'intersections',
      'values',
    ]);
    const count = await database!.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM intersection',
    );
    expect(count.rows[0]?.n).toBe('1229');

    const again = await execute(parseCommand(['fixture', FIXTURE]), service);
    expect(again.ok).toBe(true);

    const bad = await execute(
      parseCommand(['values', '--cube', 'NOPE', `${FIXTURE}values_demand.csv`]),
      service,
    );
    expect(bad.ok).toBe(false);
    expect(bad.output[0]).toContain('FAILED, nothing was saved');
    expect(bad.output[0]).toContain('unknown cube "NOPE"');
  });
});
