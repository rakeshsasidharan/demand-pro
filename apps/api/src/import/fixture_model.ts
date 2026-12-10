import { generateTimeMembers, type TimeMember } from '@demandpro/calendar';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { parseCsvLine } from './csv';

/**
 * Test support: creates the parts of a fixture that the importers do not load (dimensions, time
 * configuration and periods, scenarios, cubes and measures; those belong to model administration)
 * so a datagen fixture can be imported end to end into an empty, migrated database.
 */

async function table(directory: string, file: string): Promise<Array<Record<string, string>>> {
  const text = await readFile(join(directory, file), 'utf8');
  const [header, ...rows] = text.split('\n').filter((line) => line.trim() !== '');
  const columns = parseCsvLine(header ?? '');
  return rows.map((line) => {
    const fields = parseCsvLine(line);
    return Object.fromEntries(columns.map((column, index) => [column, fields[index] ?? '']));
  });
}

const TIME_LEVEL_NAMES = ['Year', 'Quarter', 'Month', 'Week'];

async function insertTime(client: pg.PoolClient, dimensionId: string, members: TimeMember[]) {
  const levelIds: string[] = [];
  for (const [depth, name] of TIME_LEVEL_NAMES.entries()) {
    const level = await client.query<{ id: string }>(
      'INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, $2, $3) RETURNING id',
      [dimensionId, name, depth],
    );
    levelIds.push(level.rows[0]?.id ?? '');
  }
  const root = await client.query<{ id: string }>(
    `INSERT INTO member (dimension_id, code, name) VALUES ($1, 'ALL', 'All') RETURNING id`,
    [dimensionId],
  );
  const ids = new Map<string, string>();
  const ordered = [...members].sort(
    (a, b) => a.levelIndex - b.levelIndex || a.sortOrder - b.sortOrder,
  );
  for (const period of ordered) {
    const parentId = period.parentId === undefined ? root.rows[0]?.id : ids.get(period.parentId);
    const row = await client.query<{ id: string }>(
      `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order, start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [
        dimensionId,
        period.code,
        period.name,
        parentId,
        levelIds[period.levelIndex],
        period.sortOrder,
        period.startDate,
        period.endDate,
        period.status,
      ],
    );
    ids.set(period.id, row.rows[0]?.id ?? '');
  }
}

/** Creates everything in the fixture except levels, members, intersections and values. */
export async function loadFixtureModel(pool: pg.Pool, directory: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const [time] = await table(directory, 'time_configuration.csv');
    if (time === undefined) {
      throw new Error('time_configuration.csv has no row');
    }
    const configuration = {
      type: time['type'] as 'gregorian_iso' | 'fiscal_445' | 'fiscal_454' | 'fiscal_544',
      weekStartDay: Number(time['week_start_day']) as 1 | 7,
      horizonStartYear: Number(time['horizon_start_year']),
      horizonEndYear: Number(time['horizon_end_year']),
      ...(time['fiscal_year_start_month'] === ''
        ? {}
        : {
            fiscalYearStartMonth: Number(time['fiscal_year_start_month']),
            fiscalYearStartWeekday: Number(time['fiscal_year_start_weekday']),
          }),
      ...(time['closed_through'] === '' ? {} : { closedThrough: time['closed_through'] }),
    };
    await client.query(
      `INSERT INTO time_configuration (type, fiscal_year_start_month, fiscal_year_start_weekday, week_start_day,
                                       horizon_start_year, horizon_end_year, closed_through)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        configuration.type,
        configuration.fiscalYearStartMonth ?? null,
        configuration.fiscalYearStartWeekday ?? null,
        configuration.weekStartDay,
        configuration.horizonStartYear,
        configuration.horizonEndYear,
        configuration.closedThrough ?? null,
      ],
    );
    const timeDimension = await client.query<{ id: string }>(
      `INSERT INTO dimension (code, name, kind) VALUES ('TIME', 'Time', 'time') RETURNING id`,
    );
    await insertTime(client, timeDimension.rows[0]?.id ?? '', generateTimeMembers(configuration));

    for (const row of await table(directory, 'dimensions.csv')) {
      await client.query('INSERT INTO dimension (code, name) VALUES ($1, $2)', [
        row['code'],
        row['name'],
      ]);
    }
    for (const row of await table(directory, 'scenarios.csv')) {
      await client.query('INSERT INTO scenario (code, name, is_default) VALUES ($1, $2, $3)', [
        row['code'],
        row['name'],
        row['is_default'] === 'true',
      ]);
    }
    for (const row of await table(directory, 'cubes.csv')) {
      const cube = await client.query<{ id: string }>(
        'INSERT INTO cube (code, name) VALUES ($1, $2) RETURNING id',
        [row['code'], row['name']],
      );
      const codes = (row['dimension_codes'] ?? '').split('|');
      for (const [position, code] of codes.entries()) {
        await client.query(
          `INSERT INTO cube_dimension (cube_id, dimension_id, position)
           SELECT $1, id, $3 FROM dimension WHERE code = $2`,
          [cube.rows[0]?.id, code, position],
        );
      }
    }
    for (const row of await table(directory, 'measures.csv')) {
      await client.query(
        `INSERT INTO measure (code, name, cube_id, display_order, aggregation, editable, spread_fallback, validation, number_format)
         SELECT $1, $2, c.id, $3, $4::jsonb, $5, $6, $7::jsonb, $8::jsonb FROM cube c WHERE c.code = $9`,
        [
          row['code'],
          row['name'],
          Number(row['display_order']),
          row['aggregation'],
          row['editable'] === 'true',
          row['spread_fallback'],
          row['validation'] === '' ? null : row['validation'],
          row['number_format'],
          row['cube_code'],
        ],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
