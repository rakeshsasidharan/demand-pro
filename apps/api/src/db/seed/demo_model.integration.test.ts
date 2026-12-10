import { afterAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../test_database';
import { DEMO_TIME_CONFIGURATION, seedDemoModel } from './demo_model';

const database = await createTestDatabase();

describe.skipIf(database === undefined)('demo model seed', () => {
  afterAll(async () => {
    await database!.drop();
  });

  const count = async (text: string): Promise<number> => {
    const result = await database!.pool.query<{ n: number }>(text);
    return result.rows[0]?.n ?? -1;
  };

  it('is not part of the migrations: a migrated database starts empty', async () => {
    expect(await count('SELECT count(*)::int AS n FROM dimension')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM scenario')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM planning_value')).toBe(0);
  });

  it('loads the Product/Location model, the Baseline scenario and values', async () => {
    const summary = await seedDemoModel(database!.pool);
    expect(summary).toEqual({
      seeded: true,
      products: 8,
      locations: 6,
      weeks: 105,
      intersections: expect.any(Number),
      values: expect.any(Number),
    });
    expect(summary.intersections).toBeGreaterThan(20);
    expect(summary.intersections).toBeLessThan(48);
    expect(summary.values).toBe(summary.intersections * 105 * 4);

    expect(
      await count(
        `SELECT count(*)::int AS n FROM dimension WHERE code IN ('TIME', 'PRODUCT', 'LOCATION')`,
      ),
    ).toBe(3);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM dimension_level l JOIN dimension d ON d.id = l.dimension_id WHERE d.code = 'PRODUCT'`,
      ),
    ).toBe(3);
    expect(await count('SELECT count(*)::int AS n FROM measure')).toBe(4);
    expect(
      await count(`SELECT count(*)::int AS n FROM scenario WHERE code = 'BASELINE' AND is_default`),
    ).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM worksheet')).toBe(1);
  });

  it('uses the configured calendar and marks closed periods', async () => {
    const closed = await count(
      `SELECT count(*)::int AS n FROM member WHERE status = 'closed' AND code LIKE 'Y2025-W%'`,
    );
    expect(closed).toBe(52);
    expect(DEMO_TIME_CONFIGURATION.closedThrough).toBe('2025-12-31');
    expect(await count('SELECT count(*)::int AS n FROM time_configuration')).toBe(1);
  });

  it('keeps null apart from zero: actuals exist for closed weeks only', async () => {
    const withActuals = await count(
      `SELECT count(*)::int AS n FROM planning_value v JOIN measure m ON m.id = v.measure_id WHERE m.code = 'ACTUAL_ORDERS' AND v.value IS NOT NULL`,
    );
    const withoutActuals = await count(
      `SELECT count(*)::int AS n FROM planning_value v JOIN measure m ON m.id = v.measure_id WHERE m.code = 'ACTUAL_ORDERS' AND v.value IS NULL`,
    );
    expect(withActuals).toBeGreaterThan(0);
    expect(withoutActuals).toBeGreaterThan(0);
  });

  it('only creates leaf intersections, and every leaf flag is right', async () => {
    expect(
      await count(
        `SELECT count(*)::int AS n FROM member m WHERE m.is_leaf = EXISTS (SELECT 1 FROM member c WHERE c.parent_id = m.id)`,
      ),
    ).toBe(0);
  });

  it('versions the seeded values and the model', async () => {
    expect(await count('SELECT version::int AS n FROM model_version')).toBe(1);
    expect(await count('SELECT version::int AS n FROM scenario_version')).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM planning_value WHERE version <> 1')).toBe(0);
  });

  it('is safe to run again: nothing is written the second time', async () => {
    const before = await count('SELECT count(*)::int AS n FROM planning_value');
    const again = await seedDemoModel(database!.pool);
    expect(again.seeded).toBe(false);
    expect(await count('SELECT count(*)::int AS n FROM planning_value')).toBe(before);
  });
});
