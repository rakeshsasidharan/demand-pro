import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../migrate';
import { createTestDatabase, MIGRATIONS_FOLDER } from './test_database';

/**
 * Integration tests of the schema and its triggers (tech spec §4.3) against PostgreSQL. They
 * run in a database of their own: DEMANDPRO_TEST_DATABASE_URL, a Testcontainers postgres:16,
 * or a skip when neither is available.
 */
const database = await createTestDatabase({ migrate: false });

const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';
const NOT_NULL_VIOLATION = '23502';

async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe.skipIf(database === undefined)('database schema', () => {
  let pool: pg.Pool;
  let counter = 0;
  const unique = (prefix: string): string => `${prefix}${(counter += 1)}`;

  const one = async <T = number>(text: string, values: unknown[] = []): Promise<T> => {
    const result = await pool.query<{ v: T }>(text, values);
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error(`no row returned by: ${text}`);
    }
    return row.v;
  };

  /** Runs an INSERT ... RETURNING id AS v and returns the id as a number (pg sends bigint as text). */
  const insertId = async (text: string, values: unknown[] = []): Promise<number> =>
    Number(await one<string>(text, values));

  /** The time dimension is unique, so tests share it. */
  async function timeDimension(): Promise<number> {
    const existing = await pool.query<{ id: string }>(
      `SELECT id FROM dimension WHERE kind = 'time'`,
    );
    return existing.rows[0] === undefined ? newDimension('time') : Number(existing.rows[0].id);
  }

  /** The shared time dimension with a level 0 and its root, created once. */
  async function timeScaffold(): Promise<{ time: number; level: number; root: number }> {
    const time = await timeDimension();
    const level = await pool.query<{ id: string }>(
      `SELECT id FROM dimension_level WHERE dimension_id = $1 AND depth = 0`,
      [time],
    );
    const root = await pool.query<{ id: string }>(
      `SELECT id FROM member WHERE dimension_id = $1 AND code = 'ALL'`,
      [time],
    );
    return {
      time,
      level: level.rows[0] === undefined ? await newLevel(time, 0) : Number(level.rows[0].id),
      root: root.rows[0] === undefined ? await newRoot(time) : Number(root.rows[0].id),
    };
  }

  async function newDimension(kind = 'standard'): Promise<number> {
    return insertId(
      `INSERT INTO dimension (code, name, kind) VALUES ($1, $1, $2) RETURNING id AS v`,
      [unique('DIM'), kind],
    );
  }
  async function newLevel(dimensionId: number, depth: number): Promise<number> {
    return insertId(
      `INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, $2, $3) RETURNING id AS v`,
      [dimensionId, unique('Level'), depth],
    );
  }
  async function newRoot(dimensionId: number): Promise<number> {
    return insertId(
      `INSERT INTO member (dimension_id, code, name) VALUES ($1, 'ALL', 'All') RETURNING id AS v`,
      [dimensionId],
    );
  }
  async function newMember(
    dimensionId: number,
    parentId: number,
    levelId: number,
    code = unique('M'),
  ): Promise<number> {
    return insertId(
      `INSERT INTO member (dimension_id, code, name, parent_id, level_id) VALUES ($1, $2, $2, $3, $4) RETURNING id AS v`,
      [dimensionId, code, parentId, levelId],
    );
  }
  const isLeaf = (memberId: number): Promise<boolean> =>
    one<boolean>('SELECT is_leaf AS v FROM member WHERE id = $1', [memberId]);

  /** Product (2 levels) and Location (2 levels) with two leaves each, and a cube over both. */
  async function newModel() {
    const product = await newDimension();
    const productLevels = [await newLevel(product, 0), await newLevel(product, 1)];
    const productRoot = await newRoot(product);
    const family = await newMember(product, productRoot, productLevels[0]!);
    const sku1 = await newMember(product, family, productLevels[1]!);
    const sku2 = await newMember(product, family, productLevels[1]!);

    const location = await newDimension();
    const locationLevels = [await newLevel(location, 0), await newLevel(location, 1)];
    const locationRoot = await newRoot(location);
    const region = await newMember(location, locationRoot, locationLevels[0]!);
    const site1 = await newMember(location, region, locationLevels[1]!);
    const site2 = await newMember(location, region, locationLevels[1]!);

    const cube = await insertId(`INSERT INTO cube (code, name) VALUES ($1, $1) RETURNING id AS v`, [
      unique('CUBE'),
    ]);
    await pool.query(
      `INSERT INTO cube_dimension (cube_id, dimension_id, position) VALUES ($1, $2, 0), ($1, $3, 1)`,
      [cube, product, location],
    );
    return {
      product,
      location,
      productLevels,
      locationLevels,
      productRoot,
      locationRoot,
      family,
      sku1,
      sku2,
      region,
      site1,
      site2,
      cube,
    };
  }

  beforeAll(async () => {
    pool = database!.pool;
    await runMigrations(pool, MIGRATIONS_FOLDER);
  });

  afterAll(async () => {
    await database!.drop();
  });

  describe('migrations', () => {
    it('create every table of the schema', async () => {
      const result = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
      );
      expect(result.rows.map((row) => row.table_name)).toEqual([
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

    it('are idempotent to re-run', async () => {
      const before = await one<number>(
        'SELECT count(*)::int AS v FROM drizzle.__drizzle_migrations',
      );
      await expect(runMigrations(pool, MIGRATIONS_FOLDER)).resolves.toMatchObject({
        appliedNow: 0,
        appliedTotal: before,
      });
    });

    it('create the single model_version row at version 0', async () => {
      const result = await pool.query('SELECT id, version FROM model_version');
      expect(result.rows).toEqual([{ id: 1, version: '0' }]);
    });

    it('create the indexes the cube and the hierarchy rely on', async () => {
      const result = await pool.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
      );
      const definitions = Object.fromEntries(
        result.rows.map((row) => [row.indexname, row.indexdef]),
      );
      expect(definitions['planning_value_scenario_version_idx']).toContain(
        '(scenario_id, version)',
      );
      expect(definitions['member_parent_idx']).toContain('(parent_id)');
      expect(definitions['intersection_member_ids_idx']).toContain('USING gin (member_ids)');
      expect(definitions['planning_value_pkey']).toContain(
        '(scenario_id, measure_id, intersection_id, period_id)',
      );
    });

    it('store values as numeric(18,6), nullable', async () => {
      const result = await pool.query<{
        numeric_precision: number;
        numeric_scale: number;
        is_nullable: string;
      }>(
        `SELECT numeric_precision, numeric_scale, is_nullable FROM information_schema.columns
          WHERE table_name = 'planning_value' AND column_name = 'value'`,
      );
      expect(result.rows[0]).toEqual({
        numeric_precision: 18,
        numeric_scale: 6,
        is_nullable: 'YES',
      });
    });
  });

  describe('dimensions and levels', () => {
    it('rejects a duplicate dimension code', async () => {
      const code = unique('DUP');
      await pool.query(`INSERT INTO dimension (code, name) VALUES ($1, 'A')`, [code]);
      expect(
        await sqlState(pool.query(`INSERT INTO dimension (code, name) VALUES ($1, 'B')`, [code])),
      ).toBe(UNIQUE_VIOLATION);
    });

    it('rejects an empty code and an unknown kind', async () => {
      expect(
        await sqlState(pool.query(`INSERT INTO dimension (code, name) VALUES ('  ', 'x')`)),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO dimension (code, name, kind) VALUES ($1, 'x', 'other')`, [
            unique('K'),
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('allows exactly one time dimension', async () => {
      await timeDimension();
      expect(await sqlState(newDimension('time'))).toBe(UNIQUE_VIOLATION);
    });

    it('does not let a dimension change kind', async () => {
      const dimension = await newDimension();
      expect(
        await sqlState(pool.query(`UPDATE dimension SET kind = 'time' WHERE id = $1`, [dimension])),
      ).toBe(CHECK_VIOLATION);
    });

    it('allows ten levels and rejects the 11th', async () => {
      const dimension = await newDimension();
      for (let depth = 0; depth < 10; depth += 1) {
        await newLevel(dimension, depth);
      }
      expect(await sqlState(newLevel(dimension, 10))).toBe(CHECK_VIOLATION);
      expect(await sqlState(newLevel(dimension, 3))).toBe(UNIQUE_VIOLATION);
      expect(await sqlState(newLevel(dimension, -1))).toBe(CHECK_VIOLATION);
      expect(
        await one<number>(
          'SELECT count(*)::int AS v FROM dimension_level WHERE dimension_id = $1',
          [dimension],
        ),
      ).toBe(10);
    });

    it('rejects a duplicate level name within a dimension', async () => {
      const dimension = await newDimension();
      await pool.query(
        `INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, 'Same', 0)`,
        [dimension],
      );
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, 'Same', 1)`,
            [dimension],
          ),
        ),
      ).toBe(UNIQUE_VIOLATION);
    });

    it('does not let a level with members change depth', async () => {
      const dimension = await newDimension();
      const level = await newLevel(dimension, 0);
      const root = await newRoot(dimension);
      await newMember(dimension, root, level);
      expect(
        await sqlState(pool.query(`UPDATE dimension_level SET depth = 5 WHERE id = $1`, [level])),
      ).toBe(CHECK_VIOLATION);
    });

    it('deletes the levels with their empty dimension but not a dimension that has members', async () => {
      const empty = await newDimension();
      await newLevel(empty, 0);
      await pool.query('DELETE FROM dimension WHERE id = $1', [empty]);
      expect(
        await one<number>(
          'SELECT count(*)::int AS v FROM dimension_level WHERE dimension_id = $1',
          [empty],
        ),
      ).toBe(0);

      const used = await newDimension();
      const level = await newLevel(used, 0);
      await newMember(used, await newRoot(used), level);
      expect(await sqlState(pool.query('DELETE FROM dimension WHERE id = $1', [used]))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
    });
  });

  describe('members', () => {
    it('has one system root per dimension, and only the root may be a root', async () => {
      const dimension = await newDimension();
      await newLevel(dimension, 0);
      await newRoot(dimension);
      expect(await sqlState(newRoot(dimension))).toBe(UNIQUE_VIOLATION);
      const other = await newDimension();
      expect(
        await sqlState(
          pool.query(`INSERT INTO member (dimension_id, code, name) VALUES ($1, 'TOP', 'Top')`, [
            other,
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('reserves the code ALL for the root', async () => {
      const dimension = await newDimension();
      const level = await newLevel(dimension, 0);
      const root = await newRoot(dimension);
      expect(await sqlState(newMember(dimension, root, level, 'ALL'))).toBe(CHECK_VIOLATION);
    });

    it('rejects a duplicate code in a dimension and allows it in another', async () => {
      const m = await newModel();
      expect(
        await sqlState(newMember(m.product, m.family, m.productLevels[1]!, 'SAME')),
      ).toBeUndefined();
      expect(await sqlState(newMember(m.product, m.family, m.productLevels[1]!, 'SAME'))).toBe(
        UNIQUE_VIOLATION,
      );
      expect(
        await sqlState(newMember(m.location, m.region, m.locationLevels[1]!, 'SAME')),
      ).toBeUndefined();
    });

    it('requires a child to sit exactly one level below its parent', async () => {
      const m = await newModel();
      // A leaf-level member directly under the root skips a level.
      expect(await sqlState(newMember(m.product, m.productRoot, m.productLevels[1]!))).toBe(
        CHECK_VIOLATION,
      );
      // A top-level member under a top-level parent repeats a level.
      expect(await sqlState(newMember(m.product, m.family, m.productLevels[0]!))).toBe(
        CHECK_VIOLATION,
      );
    });

    it('rejects a level or a parent from another dimension', async () => {
      const m = await newModel();
      expect(await sqlState(newMember(m.product, m.family, m.locationLevels[1]!))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
      expect(await sqlState(newMember(m.product, m.region, m.productLevels[1]!))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
    });

    it('requires a parent and a level together', async () => {
      const m = await newModel();
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO member (dimension_id, code, name, parent_id) VALUES ($1, 'X', 'X', $2)`,
            [m.product, m.family],
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('cannot form a cycle: re-parenting under a descendant breaks the level rule', async () => {
      const m = await newModel();
      expect(
        await sqlState(
          pool.query(`UPDATE member SET parent_id = $2 WHERE id = $1`, [m.family, m.sku1]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(pool.query(`UPDATE member SET parent_id = $1 WHERE id = $1`, [m.family])),
      ).toBe(CHECK_VIOLATION);
    });

    it('does not let a member move to another dimension or change level while it has children', async () => {
      const m = await newModel();
      expect(
        await sqlState(
          pool.query(`UPDATE member SET dimension_id = $2 WHERE id = $1`, [m.sku1, m.location]),
        ),
      ).toBe(CHECK_VIOLATION);
      const otherLevel = await newLevel(m.product, 5);
      expect(
        await sqlState(
          pool.query(`UPDATE member SET level_id = $2 WHERE id = $1`, [m.family, otherLevel]),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('maintains is_leaf as children are added, moved and deleted', async () => {
      const m = await newModel();
      expect(await isLeaf(m.sku1)).toBe(true);
      expect(await isLeaf(m.family)).toBe(false);
      expect(await isLeaf(m.productRoot)).toBe(false);

      const second = await newMember(m.product, m.productRoot, m.productLevels[0]!);
      expect(await isLeaf(second)).toBe(true);
      // sku2 is level 1 and `second` is level 0, so the move is legal; both parents are recomputed.
      await pool.query(`UPDATE member SET parent_id = $2 WHERE id = $1`, [m.sku2, second]);
      expect(await isLeaf(second)).toBe(false);
      expect(await isLeaf(m.family)).toBe(false); // sku1 is still under it
      await pool.query('DELETE FROM member WHERE id = $1', [m.sku2]);
      expect(await isLeaf(second)).toBe(true);
      await pool.query('DELETE FROM member WHERE id = $1', [m.sku1]);
      expect(await isLeaf(m.family)).toBe(true);
    });

    it('computes is_leaf itself: a value written by a client is ignored', async () => {
      const m = await newModel();
      await pool.query('UPDATE member SET is_leaf = true WHERE id = $1', [m.family]);
      expect(await isLeaf(m.family)).toBe(false);
      await pool.query('UPDATE member SET is_leaf = false WHERE id = $1', [m.sku1]);
      expect(await isLeaf(m.sku1)).toBe(true);
    });

    it('keeps period fields for time members', async () => {
      const m = await newModel();
      expect(
        await sqlState(
          pool.query(
            `UPDATE member SET start_date = '2025-01-01', end_date = '2025-01-07', status = 'open' WHERE id = $1`,
            [m.sku1],
          ),
        ),
      ).toBe(CHECK_VIOLATION);

      const { time, level, root } = await timeScaffold();
      expect(await sqlState(newMember(time, root, level))).toBe(CHECK_VIOLATION);
      await pool.query(
        `INSERT INTO member (dimension_id, code, name, parent_id, level_id, start_date, end_date, status)
         VALUES ($1, 'Y2025', '2025', $2, $3, '2025-01-01', '2025-12-31', 'open')`,
        [time, root, level],
      );
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO member (dimension_id, code, name, parent_id, level_id, start_date, end_date, status)
             VALUES ($1, 'BAD', 'bad', $2, $3, '2025-02-01', '2025-01-01', 'open')`,
            [time, root, level],
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO member (dimension_id, code, name, parent_id, level_id, start_date, end_date, status)
             VALUES ($1, 'BAD2', 'bad', $2, $3, '2025-01-01', '2025-01-07', 'soon')`,
            [time, root, level],
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('accepts only JSON objects as attributes', async () => {
      const m = await newModel();
      await pool.query(
        `UPDATE member SET attributes = '{"brand":"B1","rank":3,"active":true}' WHERE id = $1`,
        [m.sku1],
      );
      expect(
        await sqlState(pool.query(`UPDATE member SET attributes = '[1]' WHERE id = $1`, [m.sku1])),
      ).toBe(CHECK_VIOLATION);
    });
  });

  describe('cubes and intersections', () => {
    it('accepts an intersection of leaf members in cube dimension order', async () => {
      const m = await newModel();
      const id = await insertId(
        `INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2) RETURNING id AS v`,
        [m.cube, [m.sku1, m.site1]],
      );
      expect(id).toBeGreaterThan(0);
    });

    it('rejects a non-leaf intersection member', async () => {
      const m = await newModel();
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.family, m.site1],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.sku1, m.productRoot],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.sku1, m.region],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('rejects members in the wrong dimension order, the wrong count and unknown members', async () => {
      const m = await newModel();
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.site1, m.sku1],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.sku1],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.sku1, m.site1, m.site2],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.sku1, 999999999],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [],
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO intersection (cube_id, member_ids) VALUES ($1, ARRAY[$2::bigint, NULL])`,
            [m.cube, m.sku1],
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('rejects a duplicate intersection', async () => {
      const m = await newModel();
      await pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
        m.cube,
        [m.sku1, m.site1],
      ]);
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
            m.cube,
            [m.sku1, m.site1],
          ]),
        ),
      ).toBe(UNIQUE_VIOLATION);
    });

    it('rejects a cube without dimensions', async () => {
      const cube = await insertId(
        `INSERT INTO cube (code, name) VALUES ($1, $1) RETURNING id AS v`,
        [unique('EMPTY')],
      );
      expect(
        await sqlState(
          pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [cube, [1]]),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('keeps a member that is in an intersection a leaf, and undeletable', async () => {
      const m = await newModel();
      await pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
        m.cube,
        [m.sku1, m.site1],
      ]);
      expect(await sqlState(newMember(m.product, m.sku1, m.productLevels[1]!))).toBe(
        CHECK_VIOLATION,
      );
      expect(await sqlState(pool.query('DELETE FROM member WHERE id = $1', [m.sku1]))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
      // A member that no intersection uses can still be deleted.
      await pool.query('DELETE FROM member WHERE id = $1', [m.sku2]);
    });

    it('rejects the time dimension in a cube', async () => {
      const time = await timeDimension();
      const cube = await insertId(
        `INSERT INTO cube (code, name) VALUES ($1, $1) RETURNING id AS v`,
        [unique('T')],
      );
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO cube_dimension (cube_id, dimension_id, position) VALUES ($1, $2, 0)`,
            [cube, time],
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('fixes the dimensions of a cube once it has intersections', async () => {
      const m = await newModel();
      await pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2)`, [
        m.cube,
        [m.sku1, m.site1],
      ]);
      const extra = await newDimension();
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO cube_dimension (cube_id, dimension_id, position) VALUES ($1, $2, 2)`,
            [m.cube, extra],
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query('DELETE FROM cube_dimension WHERE cube_id = $1 AND position = 1', [m.cube]),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('rejects a duplicate dimension or position in a cube', async () => {
      const m = await newModel();
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO cube_dimension (cube_id, dimension_id, position) VALUES ($1, $2, 5)`,
            [m.cube, m.product],
          ),
        ),
      ).toBe(UNIQUE_VIOLATION);
    });

    it('deletes a cube without intersections together with its dimension list', async () => {
      const m = await newModel();
      await pool.query('DELETE FROM cube WHERE id = $1', [m.cube]);
      expect(
        await one<number>('SELECT count(*)::int AS v FROM cube_dimension WHERE cube_id = $1', [
          m.cube,
        ]),
      ).toBe(0);
    });

    it('looks up intersections by member with the GIN index', async () => {
      const m = await newModel();
      await pool.query(`INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2), ($1, $3)`, [
        m.cube,
        [m.sku1, m.site1],
        [m.sku2, m.site1],
      ]);
      expect(
        await one<number>(
          'SELECT count(*)::int AS v FROM intersection WHERE member_ids @> ARRAY[$1::bigint]',
          [m.site1],
        ),
      ).toBe(2);
    });
  });

  describe('measures', () => {
    const baseMeasure = (cube: number, code: string, overrides: Record<string, unknown> = {}) => {
      const values = {
        code,
        cube,
        aggregation: JSON.stringify({ default: 'sum' }),
        numberFormat: JSON.stringify({ decimals: 0 }),
        fallback: 'equal',
        validation: null,
        levels: null,
        ...overrides,
      };
      return pool.query(
        `INSERT INTO measure (code, name, cube_id, aggregation, number_format, spread_fallback, validation, editable_levels)
         VALUES ($1, $1, $2, $3::jsonb, $4::jsonb, $5, $6::jsonb, $7::jsonb)`,
        [
          values.code,
          values.cube,
          values.aggregation,
          values.numberFormat,
          values.fallback,
          values.validation,
          values.levels,
        ],
      );
    };

    it('stores a valid definition and rejects bad shapes', async () => {
      const m = await newModel();
      await baseMeasure(m.cube, unique('MEAS'));
      expect(await sqlState(baseMeasure(m.cube, unique('MEAS'), { aggregation: '[]' }))).toBe(
        CHECK_VIOLATION,
      );
      expect(
        await sqlState(baseMeasure(m.cube, unique('MEAS'), { aggregation: '{"overrides":[]}' })),
      ).toBe(CHECK_VIOLATION);
      expect(await sqlState(baseMeasure(m.cube, unique('MEAS'), { numberFormat: '"text"' }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await sqlState(baseMeasure(m.cube, unique('MEAS'), { fallback: 'zero' }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await sqlState(baseMeasure(m.cube, unique('MEAS'), { validation: '5' }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await sqlState(baseMeasure(m.cube, unique('MEAS'), { levels: '[]' }))).toBe(
        CHECK_VIOLATION,
      );
    });

    it('rejects a duplicate measure code and an unknown cube', async () => {
      const m = await newModel();
      const code = unique('MEAS');
      await baseMeasure(m.cube, code);
      expect(await sqlState(baseMeasure(m.cube, code))).toBe(UNIQUE_VIOLATION);
      expect(await sqlState(baseMeasure(987654321, unique('MEAS')))).toBe(FOREIGN_KEY_VIOLATION);
    });
  });

  describe('scenarios, versions and values', () => {
    async function newScenario(isDefault = false): Promise<number> {
      return insertId(
        `INSERT INTO scenario (code, name, is_default) VALUES ($1, $1, $2) RETURNING id AS v`,
        [unique('SCN'), isDefault],
      );
    }

    it('creates a scenario_version row at 0 with each scenario', async () => {
      const scenario = await newScenario();
      expect(
        await one<string>(
          'SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1',
          [scenario],
        ),
      ).toBe('0');
    });

    it('allows only one default scenario', async () => {
      await pool.query(`UPDATE scenario SET is_default = false`);
      await newScenario(true);
      expect(await sqlState(newScenario(true))).toBe(UNIQUE_VIOLATION);
    });

    it('does not allow an archived default scenario or an unknown status', async () => {
      const scenario = await newScenario();
      expect(
        await sqlState(
          pool.query(`UPDATE scenario SET status = 'deleted' WHERE id = $1`, [scenario]),
        ),
      ).toBe(CHECK_VIOLATION);
      await pool.query(`UPDATE scenario SET is_default = false`);
      const def = await newScenario(true);
      expect(
        await sqlState(pool.query(`UPDATE scenario SET status = 'archived' WHERE id = $1`, [def])),
      ).toBe(CHECK_VIOLATION);
    });

    async function valueFixture() {
      const m = await newModel();
      const measure = await insertId(
        `INSERT INTO measure (code, name, cube_id, aggregation, number_format) VALUES ($1, $1, $2, '{"default":"sum"}', '{"decimals":2}') RETURNING id AS v`,
        [unique('MEAS'), m.cube],
      );
      const intersection = await insertId(
        `INSERT INTO intersection (cube_id, member_ids) VALUES ($1, $2) RETURNING id AS v`,
        [m.cube, [m.sku1, m.site1]],
      );
      return { ...m, measure, intersection, scenario: await newScenario() };
    }

    const insertValue = (
      f: { scenario: number; measure: number; intersection: number },
      period: number,
      value: string | null,
      version = 1,
    ) =>
      pool.query(
        `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [f.scenario, f.measure, f.intersection, period, value, version],
      );

    it('stores null apart from zero, rounds to 6 decimals and rejects overflow', async () => {
      const f = await valueFixture();
      await insertValue(f, f.family, null);
      await insertValue(f, f.productRoot, '0');
      await insertValue(f, f.region, '1.23456789');
      const rows = await pool.query<{ period_id: string; value: string | null }>(
        `SELECT period_id::text, value::text FROM planning_value WHERE scenario_id = $1 ORDER BY period_id`,
        [f.scenario],
      );
      const byPeriod = new Map(rows.rows.map((row) => [Number(row.period_id), row.value]));
      expect(byPeriod.get(f.family)).toBeNull();
      expect(byPeriod.get(f.productRoot)).toBe('0.000000');
      expect(byPeriod.get(f.region)).toBe('1.234568');
      expect(await sqlState(insertValue(f, f.locationRoot, '1000000000000'))).toBe('22003');
    });

    it('keys holds by scenario, measure, intersection and period and removes them with their objects', async () => {
      const f = await valueFixture();
      const hold = (period: number, user: string | null = 'planner') =>
        pool.query(
          `INSERT INTO cell_hold (scenario_id, measure_id, intersection_id, period_id, held_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [f.scenario, f.measure, f.intersection, period, user],
        );
      const count = () =>
        one<number>('SELECT count(*)::int AS v FROM cell_hold WHERE scenario_id = $1', [
          f.scenario,
        ]);
      await hold(f.family);
      await hold(f.region, null);
      expect(await sqlState(hold(f.family))).toBe(UNIQUE_VIOLATION);
      expect(await count()).toBe(2);
      const stored = await pool.query<{ held_by: string | null; held_at: Date }>(
        'SELECT held_by, held_at FROM cell_hold WHERE scenario_id = $1 ORDER BY period_id',
        [f.scenario],
      );
      expect(stored.rows[0]?.held_by).toBe('planner');
      expect(stored.rows[0]?.held_at).toBeInstanceOf(Date);
      expect(await sqlState(hold(999_999_999))).toBe('23503');
      // A hold goes with the intersection it sits on.
      await pool.query('DELETE FROM intersection WHERE id = $1', [f.intersection]);
      expect(await count()).toBe(0);
    });

    it('removes the holds of a deleted scenario and records when holds last changed', async () => {
      const f = await valueFixture();
      await pool.query(
        `INSERT INTO cell_hold (scenario_id, measure_id, intersection_id, period_id)
         VALUES ($1, $2, $3, $4)`,
        [f.scenario, f.measure, f.intersection, f.family],
      );
      expect(
        await one<string>(
          'SELECT holds_version::text AS v FROM scenario_version WHERE scenario_id = $1',
          [f.scenario],
        ),
      ).toBe('0');
      expect(
        await sqlState(
          pool.query('UPDATE scenario_version SET holds_version = -1 WHERE scenario_id = $1', [
            f.scenario,
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
      await pool.query('DELETE FROM scenario WHERE id = $1', [f.scenario]);
      expect(
        await one<number>('SELECT count(*)::int AS v FROM cell_hold WHERE scenario_id = $1', [
          f.scenario,
        ]),
      ).toBe(0);
    });

    it('is keyed by scenario, measure, intersection and period', async () => {
      const f = await valueFixture();
      await insertValue(f, f.family, '5');
      expect(await sqlState(insertValue(f, f.family, '6'))).toBe(UNIQUE_VIOLATION);
    });

    it('rejects values for unknown references, a missing version or a negative one', async () => {
      const f = await valueFixture();
      expect(await sqlState(insertValue({ ...f, scenario: 987654321 }, f.family, '1'))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
      expect(await sqlState(insertValue({ ...f, measure: 987654321 }, f.family, '1'))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
      expect(await sqlState(insertValue({ ...f, intersection: 987654321 }, f.family, '1'))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
      expect(await sqlState(insertValue(f, 987654321, '1'))).toBe(FOREIGN_KEY_VIOLATION);
      expect(await sqlState(insertValue(f, f.family, '1', -1))).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          pool.query(
            `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id) VALUES ($1, $2, $3, $4)`,
            [f.scenario, f.measure, f.intersection, f.family],
          ),
        ),
      ).toBe(NOT_NULL_VIOLATION);
    });

    it('lets the cube read what changed after a version with the (scenario, version) index', async () => {
      const f = await valueFixture();
      await insertValue(f, f.family, '1', 3);
      await insertValue(f, f.productRoot, '2', 5);
      await insertValue(f, f.region, '3', 7);
      const result = await pool.query(
        `SELECT period_id FROM planning_value WHERE scenario_id = $1 AND version > $2 ORDER BY version`,
        [f.scenario, 4],
      );
      expect(result.rows).toHaveLength(2);
    });

    it('keeps values from being orphaned: an intersection with values cannot be deleted', async () => {
      const f = await valueFixture();
      await insertValue(f, f.family, '1');
      expect(
        await sqlState(pool.query('DELETE FROM intersection WHERE id = $1', [f.intersection])),
      ).toBe(FOREIGN_KEY_VIOLATION);
    });
  });

  describe('worksheets', () => {
    async function worksheetFixture() {
      const m = await newModel();
      const { time, level, root } = await timeScaffold();
      const periods: number[] = [];
      for (const code of [unique('P'), unique('P')]) {
        periods.push(
          await insertId(
            `INSERT INTO member (dimension_id, code, name, parent_id, level_id, start_date, end_date, status)
             VALUES ($1, $2, $2, $3, $4, '2025-01-01', '2025-01-07', 'open') RETURNING id AS v`,
            [time, code, root, level],
          ),
        );
      }
      const measure = await insertId(
        `INSERT INTO measure (code, name, cube_id, aggregation, number_format) VALUES ($1, $1, $2, '{"default":"sum"}', '{"decimals":0}') RETURNING id AS v`,
        [unique('MEAS'), m.cube],
      );
      return { ...m, periods, measure };
    }

    const insertWorksheet = (
      f: { periods: number[]; measure: number },
      overrides: {
        name?: string;
        rows: number[];
        slicers?: number[];
        measures?: number[];
        periods?: number[];
      },
    ) =>
      pool.query(
        `INSERT INTO worksheet (name, row_dimension_ids, slicer_dimension_ids, measure_ids, horizon_start_period_id, horizon_end_period_id, default_view)
         VALUES ($1, $2, $3, $4, $5, $6, '{"rowDepths":{},"timeDepth":2}')`,
        [
          overrides.name ?? unique('Sheet'),
          overrides.rows,
          overrides.slicers ?? [],
          overrides.measures ?? [f.measure],
          (overrides.periods ?? f.periods)[0],
          (overrides.periods ?? f.periods)[1],
        ],
      );

    it('stores a valid worksheet', async () => {
      const f = await worksheetFixture();
      await insertWorksheet(f, { rows: [f.product, f.location] });
    });

    it('needs at least one row dimension, and rows and slicers must not overlap', async () => {
      const f = await worksheetFixture();
      expect(await sqlState(insertWorksheet(f, { rows: [] }))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insertWorksheet(f, { rows: [f.product], slicers: [f.product] }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await sqlState(insertWorksheet(f, { rows: [f.product, f.product] }))).toBe(
        CHECK_VIOLATION,
      );
    });

    it('rejects references that do not exist', async () => {
      const f = await worksheetFixture();
      expect(await sqlState(insertWorksheet(f, { rows: [f.product, 987654321] }))).toBe(
        FOREIGN_KEY_VIOLATION,
      );
      expect(await sqlState(insertWorksheet(f, { rows: [f.product], measures: [987654321] }))).toBe(
        CHECK_VIOLATION,
      );
      expect(
        await sqlState(insertWorksheet(f, { rows: [f.product], measures: [f.measure, f.measure] })),
      ).toBe(CHECK_VIOLATION);
    });

    it('needs a horizon of time periods', async () => {
      const f = await worksheetFixture();
      expect(
        await sqlState(
          insertWorksheet(f, { rows: [f.product], periods: [f.family, f.periods[1]!] }),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(
          insertWorksheet(f, { rows: [f.product], periods: [f.periods[0]!, 987654321] }),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('has unique names', async () => {
      const f = await worksheetFixture();
      await insertWorksheet(f, { name: 'Review', rows: [f.product] });
      expect(await sqlState(insertWorksheet(f, { name: 'Review', rows: [f.product] }))).toBe(
        UNIQUE_VIOLATION,
      );
    });
  });

  describe('time configuration, edit operations, import jobs and versions', () => {
    const insertTime = (values: Record<string, unknown>) =>
      pool.query(
        `INSERT INTO time_configuration (type, fiscal_year_start_month, fiscal_year_start_weekday, week_start_day, horizon_start_year, horizon_end_year)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          values['type'] ?? 'gregorian_iso',
          values['month'] ?? null,
          values['weekday'] ?? null,
          values['weekStart'] ?? 1,
          values['start'] ?? 2025,
          values['end'] ?? 2026,
        ],
      );

    it('holds a single, consistent row', async () => {
      await pool.query('DELETE FROM time_configuration');
      await insertTime({});
      expect(await sqlState(insertTime({}))).toBe(UNIQUE_VIOLATION);
      await pool.query('DELETE FROM time_configuration');
      expect(await sqlState(insertTime({ type: 'fiscal_445' }))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insertTime({ type: 'gregorian_iso', month: 2, weekday: 1 }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await sqlState(insertTime({ type: 'fiscal_445', month: 13, weekday: 1 }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await sqlState(insertTime({ weekStart: 3 }))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insertTime({ start: 2026, end: 2025 }))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insertTime({ type: 'weekly' }))).toBe(CHECK_VIOLATION);
      await insertTime({ type: 'fiscal_445', month: 2, weekday: 1 });
      await pool.query('DELETE FROM time_configuration');
    });

    it('records edit operations with checked method, source and counts', async () => {
      const m = await newModel();
      const measure = await insertId(
        `INSERT INTO measure (code, name, cube_id, aggregation, number_format) VALUES ($1, $1, $2, '{"default":"sum"}', '{"decimals":0}') RETURNING id AS v`,
        [unique('MEAS'), m.cube],
      );
      const scenario = await insertId(
        `INSERT INTO scenario (code, name) VALUES ($1, $1) RETURNING id AS v`,
        [unique('SCN')],
      );
      const insert = (method: string, source: string, leaves: number, scope = '{"PRODUCT":1}') =>
        pool.query(
          `INSERT INTO edit_operation (scenario_id, measure_id, scope, old_aggregate, new_aggregate, method, leaf_count, source, "user")
           VALUES ($1, $2, $3::jsonb, 10, 20, $4, $5, $6, 'planner')`,
          [scenario, measure, scope, method, leaves, source],
        );
      await insert('proportional', 'ui', 12);
      for (const method of ['clear', 'hold', 'release']) {
        await insert(method, 'ui', 3);
      }
      expect(await sqlState(insert('magic', 'ui', 12))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert('set', 'api', 12))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert('set', 'ui', -1))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert('set', 'ui', 1, '[]'))).toBe(CHECK_VIOLATION);
      const withReason = (note: string, held = 0) =>
        pool.query(
          `INSERT INTO edit_operation (scenario_id, measure_id, scope, method, leaf_count, held_count, reason_code, note, source)
           VALUES ($1, $2, '{"PRODUCT":1}'::jsonb, 'set', 1, $4, 'PROMO', $3, 'ui')`,
          [scenario, measure, note, held],
        );
      await withReason('x'.repeat(500));
      expect(await sqlState(withReason('x'.repeat(501)))).toBe(CHECK_VIOLATION);
      expect(await sqlState(withReason('ok', -1))).toBe(CHECK_VIOLATION);
      const row = await pool.query<{ at: Date; user: string }>(
        'SELECT at, "user" FROM edit_operation WHERE scenario_id = $1 ORDER BY id',
        [scenario],
      );
      expect(row.rows[0]?.user).toBe('planner');
      expect(row.rows[0]?.at).toBeInstanceOf(Date);
    });

    it('keeps override reasons unique by code and refuses an override that is not an object', async () => {
      const code = unique('REASON');
      await pool.query(`INSERT INTO override_reason (code, name) VALUES ($1, 'Promotion')`, [code]);
      expect(
        await sqlState(
          pool.query(`INSERT INTO override_reason (code, name) VALUES ($1, 'Again')`, [code]),
        ),
      ).toBe(UNIQUE_VIOLATION);
      expect(
        await sqlState(
          pool.query(`INSERT INTO override_reason (code, name) VALUES ('  ', 'Blank')`),
        ),
      ).toBe(CHECK_VIOLATION);
      const stored = await pool.query<{ active: boolean; sort_order: number }>(
        'SELECT active, sort_order FROM override_reason WHERE code = $1',
        [code],
      );
      expect(stored.rows[0]).toEqual({ active: true, sort_order: 0 });

      const m = await newModel();
      const insertMeasure = (override: string) =>
        pool.query(
          `INSERT INTO measure (code, name, cube_id, aggregation, number_format, override)
           VALUES ($1, $1, $2, '{"default":"sum"}', '{"decimals":0}', $3::jsonb)`,
          [unique('MEAS'), m.cube, override],
        );
      await insertMeasure('{"baselineMeasureId":"1"}');
      expect(await sqlState(insertMeasure('[]'))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insertMeasure('{"reasonRequiredAbovePct":10}'))).toBe(CHECK_VIOLATION);
    });

    it('tracks import jobs by uuid with a checked type and status', async () => {
      const id = await one<string>(
        `INSERT INTO import_job (type, s3_key, created_by) VALUES ('members', 'imports/x/members.csv', 'admin') RETURNING id::text AS v`,
      );
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(await one<string>('SELECT status AS v FROM import_job WHERE id = $1', [id])).toBe(
        'pending',
      );
      await pool.query(
        `UPDATE import_job SET status = 'succeeded', report = '{"rows":3}', finished_at = now() WHERE id = $1`,
        [id],
      );
      expect(
        await sqlState(pool.query(`INSERT INTO import_job (type) VALUES ('everything')`)),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(pool.query(`UPDATE import_job SET status = 'done' WHERE id = $1`, [id])),
      ).toBe(CHECK_VIOLATION);
      expect(
        await sqlState(pool.query(`UPDATE import_job SET report = '[]' WHERE id = $1`, [id])),
      ).toBe(CHECK_VIOLATION);
    });

    it('keeps model_version to a single row that only goes up in the service', async () => {
      expect(
        await sqlState(pool.query(`INSERT INTO model_version (id, version) VALUES (2, 0)`)),
      ).toBe(CHECK_VIOLATION);
      expect(await sqlState(pool.query(`UPDATE model_version SET version = -1`))).toBe(
        CHECK_VIOLATION,
      );
      await pool.query('UPDATE model_version SET version = version + 1');
      expect(await one<string>('SELECT version::text AS v FROM model_version')).toBe('1');
      await pool.query('UPDATE model_version SET version = 0');
    });
  });
});
