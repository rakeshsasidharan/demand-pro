import { buildDimensionIndex } from '@demandpro/hierarchy';
import type pg from 'pg';
import { prng, randomMembers } from './test_support';

/**
 * Test support: writes a small random model straight into a migrated database, so the cube can be
 * compared with SQL over the same rows. Two standard dimensions of ragged random trees, a time
 * dimension with two years of weeks, one cube, one scenario, and integer values with some nulls.
 */
export interface RandomModel {
  readonly cubeId: string;
  readonly scenarioId: string;
  readonly measureIds: Readonly<Record<string, string>>;
  readonly dimensionIds: readonly string[];
  /** Database member ids per standard dimension (any level, including the root). */
  readonly members: readonly (readonly string[])[];
  /** Database ids of the weeks, in time order. */
  readonly weeks: readonly string[];
  readonly yearIds: readonly string[];
}

const MEASURES = ['A', 'B', 'W'] as const;

export async function insertRandomModel(pool: pg.Pool, seed: number): Promise<RandomModel> {
  const random = prng(seed);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dimensionIds: string[] = [];
    const members: string[][] = [];
    const leafIds: string[][] = [];
    for (const code of ['P', 'L']) {
      const dimension = await client.query<{ id: string }>(
        `INSERT INTO dimension (code, name) VALUES ($1, $1) RETURNING id`,
        [code],
      );
      const dimensionId = dimension.rows[0]?.id ?? '';
      dimensionIds.push(dimensionId);
      const tree = randomMembers(random, 3, 4);
      const index = buildDimensionIndex(tree);
      const levels: string[] = [];
      for (let depth = 0; depth < 3; depth += 1) {
        const level = await client.query<{ id: string }>(
          'INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, $2, $3) RETURNING id',
          [dimensionId, `Level ${depth}`, depth],
        );
        levels.push(level.rows[0]?.id ?? '');
      }
      const ids: string[] = [];
      for (const [position, parent] of tree.parentIndex.entries()) {
        const depth = tree.levelIndex[position] as number;
        const row = await client.query<{ id: string }>(
          `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order)
           VALUES ($1, $2, $2, $3, $4, $5) RETURNING id`,
          [
            dimensionId,
            position === 0 ? 'ALL' : `${code}${position}`,
            parent === -1 ? null : ids[parent],
            parent === -1 ? null : levels[depth - 1],
            tree.sortOrder[position],
          ],
        );
        ids.push(row.rows[0]?.id ?? '');
      }
      members.push(ids);
      leafIds.push([...index.leafMembers].map((member) => ids[member] ?? ''));
    }

    const time = await client.query<{ id: string }>(
      `INSERT INTO dimension (code, name, kind) VALUES ('TIME', 'Time', 'time') RETURNING id`,
    );
    const timeId = time.rows[0]?.id ?? '';
    const yearLevel = await client.query<{ id: string }>(
      `INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, 'Year', 0) RETURNING id`,
      [timeId],
    );
    const weekLevel = await client.query<{ id: string }>(
      `INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, 'Week', 1) RETURNING id`,
      [timeId],
    );
    const root = await client.query<{ id: string }>(
      `INSERT INTO member (dimension_id, code, name) VALUES ($1, 'ALL', 'All') RETURNING id`,
      [timeId],
    );
    const yearIds: string[] = [];
    const weeks: string[] = [];
    for (let year = 0; year < 2; year += 1) {
      const y = await client.query<{ id: string }>(
        `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order, start_date, end_date, status)
         VALUES ($1, $2, $2, $3, $4, $5, $6, $7, 'open') RETURNING id`,
        [
          timeId,
          `Y${2025 + year}`,
          root.rows[0]?.id,
          yearLevel.rows[0]?.id,
          year + 1,
          `${2025 + year}-01-01`,
          `${2025 + year}-12-31`,
        ],
      );
      yearIds.push(y.rows[0]?.id ?? '');
      for (let week = 0; week < 8; week += 1) {
        const start = new Date(Date.UTC(2025 + year, 0, 1 + week * 7));
        const end = new Date(start.getTime() + 6 * 86_400_000);
        const w = await client.query<{ id: string }>(
          `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order, start_date, end_date, status)
           VALUES ($1, $2, $2, $3, $4, $5, $6, $7, 'open') RETURNING id`,
          [
            timeId,
            `Y${2025 + year}-W${week + 1}`,
            y.rows[0]?.id,
            weekLevel.rows[0]?.id,
            week + 1,
            start.toISOString().slice(0, 10),
            end.toISOString().slice(0, 10),
          ],
        );
        weeks.push(w.rows[0]?.id ?? '');
      }
    }

    const cube = await client.query<{ id: string }>(
      `INSERT INTO cube (code, name) VALUES ('C', 'C') RETURNING id`,
    );
    const cubeId = cube.rows[0]?.id ?? '';
    for (const [position, id] of dimensionIds.entries()) {
      await client.query(
        'INSERT INTO cube_dimension (cube_id, dimension_id, position) VALUES ($1, $2, $3)',
        [cubeId, id, position],
      );
    }
    const scenario = await client.query<{ id: string }>(
      `INSERT INTO scenario (code, name, is_default) VALUES ('S', 'S', true) RETURNING id`,
    );
    const scenarioId = scenario.rows[0]?.id ?? '';
    const measureIds: Record<string, string> = {};
    for (const [order, code] of MEASURES.entries()) {
      const measure = await client.query<{ id: string }>(
        `INSERT INTO measure (code, name, cube_id, display_order, aggregation, number_format)
         VALUES ($1, $1, $2, $3, '{"default":"sum"}', '{"decimals":0,"thousandsSeparator":true,"negativeStyle":"minus"}')
         RETURNING id`,
        [code, cubeId, order],
      );
      measureIds[code] = measure.rows[0]?.id ?? '';
    }

    const intersectionIds: string[] = [];
    for (const left of leafIds[0] ?? []) {
      for (const right of leafIds[1] ?? []) {
        if (random() < 0.6) {
          const row = await client.query<{ id: string }>(
            'INSERT INTO intersection (cube_id, member_ids) VALUES ($1, ARRAY[$2::bigint, $3::bigint]) RETURNING id',
            [cubeId, left, right],
          );
          intersectionIds.push(row.rows[0]?.id ?? '');
        }
      }
    }
    for (const measure of Object.values(measureIds)) {
      for (const intersection of intersectionIds) {
        for (const week of weeks) {
          if (random() < 0.2) {
            continue; // no row at all: also null
          }
          const value = random() < 0.1 ? null : Math.floor(random() * 50) - 5;
          await client.query(
            `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
             VALUES ($1, $2, $3, $4, $5, 0)`,
            [scenarioId, measure, intersection, week, value],
          );
        }
      }
    }
    await client.query('COMMIT');
    return { cubeId, scenarioId, measureIds, dimensionIds, members, weeks, yearIds };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
