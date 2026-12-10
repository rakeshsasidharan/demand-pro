import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { loadScenarioCube, type LoadedCube } from './load_from_db';
import { insertRandomModel, type RandomModel } from './random_model';
import { ScenarioCube } from './scenario_cube';
import { prng } from './test_support';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const database = await createTestDatabase();

/** The brute-force SQL oracle: aggregates base rows with no cube involved. */
const ORACLE: Record<string, string> = {
  sum: 'sum(pv.value)',
  average: 'avg(pv.value)',
  min: 'min(pv.value)',
  max: 'max(pv.value)',
  weightedAverage: 'sum(pv.value * wv.value) / nullif(sum(wv.value), 0)',
};

const RULES: Record<string, string> = {
  sum: '{"default":"sum"}',
  average: '{"default":"average"}',
  min: '{"default":"min"}',
  max: '{"default":"max"}',
  weightedAverage: '{"default":"weightedAverage","weightMeasureId":"W"}',
};

describe.skipIf(database === undefined)('cube against the brute-force SQL oracle', () => {
  let db: TestDatabase;
  const models: RandomModel[] = [];

  beforeAll(async () => {
    // Each seed is a separate database so the models do not mix.
    db = (await createTestDatabase())!;
    models.push(await insertRandomModel(db.pool, 20260101));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function oracle(
    model: RandomModel,
    rule: string,
    tuple: string[],
    period: string,
  ): Promise<number | null> {
    const weighted = rule === 'weightedAverage';
    const result = await db.pool.query<{ v: string | null }>(
      `WITH RECURSIVE
         a(id) AS (SELECT $4::bigint UNION ALL SELECT m.id FROM member m JOIN a ON m.parent_id = a.id),
         b(id) AS (SELECT $5::bigint UNION ALL SELECT m.id FROM member m JOIN b ON m.parent_id = b.id),
         p(id) AS (SELECT $6::bigint UNION ALL SELECT m.id FROM member m JOIN p ON m.parent_id = p.id)
       SELECT ${ORACLE[rule]} AS v
         FROM planning_value pv
         JOIN intersection i ON i.id = pv.intersection_id
         ${
           weighted
             ? `JOIN planning_value wv ON wv.scenario_id = pv.scenario_id AND wv.measure_id = $3
                  AND wv.intersection_id = pv.intersection_id AND wv.period_id = pv.period_id`
             : ''
         }
        WHERE pv.scenario_id = $1 AND pv.measure_id = $2 AND pv.value IS NOT NULL AND $3::bigint IS NOT NULL
          ${weighted ? 'AND wv.value IS NOT NULL' : ''}
          AND i.member_ids[1] IN (SELECT id FROM a) AND i.member_ids[2] IN (SELECT id FROM b)
          AND pv.period_id IN (SELECT id FROM p)`,
      [model.scenarioId, model.measureIds['A'], model.measureIds['W'], tuple[0], tuple[1], period],
    );
    const value = result.rows[0]?.v;
    return value === null || value === undefined ? null : Number(value);
  }

  function expectClose(actual: number | null, expected: number | null): void {
    if (expected === null) {
      expect(actual).toBeNull();
    } else {
      expect(actual).not.toBeNull();
      expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(
        1e-9 * Math.max(1, Math.abs(expected)),
      );
    }
  }

  it('loads structure, values and the scenario version from Postgres', async () => {
    const model = models[0] as RandomModel;
    const loaded = await loadScenarioCube(db.pool, {
      cubeId: model.cubeId,
      scenarioId: model.scenarioId,
    });
    expect(loaded.structure.weekCount).toBe(16);
    expect(loaded.structure.rowCount).toBeGreaterThan(10);
    expect(loaded.measures.map((measure) => measureCode(loaded, measure.id))).toEqual([
      'A',
      'B',
      'W',
    ]);
    expect(loaded.version).toBe(0);
    expect(loaded.cube.memoryBytes()).toBeGreaterThan(0);
  });

  it('rejects an unknown cube or scenario', async () => {
    const model = models[0] as RandomModel;
    await expect(
      loadScenarioCube(db.pool, { cubeId: 999_999, scenarioId: model.scenarioId }),
    ).rejects.toThrow('unknown cube');
    await expect(
      loadScenarioCube(db.pool, { cubeId: model.cubeId, scenarioId: 999_999 }),
    ).rejects.toThrow('unknown scenario');
  });

  for (const [rule, aggregation] of Object.entries(RULES)) {
    it(`${rule} matches the oracle on randomized scopes (fast and general paths)`, async () => {
      const model = models[0] as RandomModel;
      await db.pool.query(`UPDATE measure SET aggregation = $1::jsonb WHERE code = 'A'`, [
        aggregation,
      ]);
      const loaded = await loadScenarioCube(db.pool, {
        cubeId: model.cubeId,
        scenarioId: model.scenarioId,
      });
      const general = new ScenarioCube(loaded.structure, loaded.measures, loaded.values, {
        forceGeneralPath: true,
      });
      const random = prng(rule.length * 1000 + 7);
      const pick = (items: readonly string[]): string =>
        items[Math.floor(random() * items.length)] as string;
      const periods = [...model.yearIds, ...model.weeks];
      const measure = model.measureIds['A'] as string;
      let compared = 0;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const tuple = [pick(model.members[0] as string[]), pick(model.members[1] as string[])];
        const period = pick(periods);
        const expected = await oracle(model, rule, tuple, period);
        const memberIndexes = tuple.map(
          (id, d) => loaded.structure.dimensions[d]?.idToIndex.get(id) as number,
        );
        const periodIndex = loaded.structure.time.idToIndex.get(period) as number;
        expectClose(loaded.cube.cell(measure, memberIndexes, periodIndex), expected);
        expectClose(general.cell(measure, memberIndexes, periodIndex), expected);
        if (expected !== null) {
          compared += 1;
        }
      }
      expect(compared).toBeGreaterThan(10);
    });
  }

  it('applying database edits incrementally equals reloading from Postgres', async () => {
    const model = models[0] as RandomModel;
    await db.pool.query(`UPDATE measure SET aggregation = '{"default":"sum"}' WHERE code = 'A'`);
    const loaded = await loadScenarioCube(db.pool, {
      cubeId: model.cubeId,
      scenarioId: model.scenarioId,
    });
    const measure = model.measureIds['A'] as string;
    const roots = loaded.structure.dimensions.map((dimension) => dimension.roots[0] as number);
    const before = loaded.cube.cellOverWeeks(measure, roots, 0, 16);
    const rows = await db.pool.query<{ intersection_id: string; period_id: string }>(
      `SELECT intersection_id, period_id FROM planning_value WHERE scenario_id = $1 AND measure_id = $2 LIMIT 6`,
      [model.scenarioId, measure],
    );
    const edits = [];
    for (const [index, row] of rows.rows.entries()) {
      await db.pool.query(
        `UPDATE planning_value SET value = $4 WHERE scenario_id = $1 AND measure_id = $2 AND intersection_id = $3 AND period_id = $5`,
        [model.scenarioId, measure, row.intersection_id, 1000 + index, row.period_id],
      );
      const period = loaded.structure.time.idToIndex.get(row.period_id) as number;
      edits.push({
        measureId: measure,
        row: loaded.structure.rowOf.get(row.intersection_id) as number,
        week: loaded.structure.time.leafLo[period] as number,
        value: 1000 + index,
      });
    }
    loaded.cube.applyEdits(edits);
    const reloaded = await loadScenarioCube(db.pool, {
      cubeId: model.cubeId,
      scenarioId: model.scenarioId,
    });
    const after = loaded.cube.cellOverWeeks(measure, roots, 0, 16);
    expect(after).toBe(reloaded.cube.cellOverWeeks(measure, roots, 0, 16));
    expect(after).not.toBe(before);
  });
});

function measureCode(loaded: LoadedCube, id: string): string {
  return loaded.measureCodes.get(id) ?? '';
}
