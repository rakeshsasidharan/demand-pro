import {
  generateTimeMembers,
  TIME_LEVELS,
  validateTime,
  type TimeMember,
} from '@demandpro/calendar';
import type { BlockingData, TimeConfiguration } from '@demandpro/domain';
import { ModelConstraintError, ModelValidationError } from './errors';
import { diffFields, type MutationOutcome, type Tx } from './transaction';

interface ConfigRow {
  type: TimeConfiguration['type'];
  fiscal_year_start_month: number | null;
  fiscal_year_start_weekday: number | null;
  week_start_day: 1 | 7;
  horizon_start_year: number;
  horizon_end_year: number;
  closed_through: string | null;
}

function toConfiguration(row: ConfigRow): TimeConfiguration {
  return {
    type: row.type,
    ...(row.fiscal_year_start_month === null || row.fiscal_year_start_weekday === null
      ? {}
      : {
          fiscalYearStart: {
            month: row.fiscal_year_start_month,
            weekday: row.fiscal_year_start_weekday,
          },
        }),
    weekStartDay: row.week_start_day,
    horizonStartYear: row.horizon_start_year,
    horizonEndYear: row.horizon_end_year,
    ...(row.closed_through === null ? {} : { closedThrough: row.closed_through }),
  };
}

const CONFIG_SELECT = `
  SELECT type, fiscal_year_start_month, fiscal_year_start_weekday, week_start_day,
         horizon_start_year, horizon_end_year, closed_through::text
    FROM time_configuration WHERE id = 1`;

export async function loadTimeConfiguration(tx: Tx): Promise<TimeConfiguration | undefined> {
  const result = await tx.query<ConfigRow>(CONFIG_SELECT);
  const row = result.rows[0];
  return row === undefined ? undefined : toConfiguration(row);
}

export interface TimeConfigurationResult {
  configuration: TimeConfiguration;
  addedMembers: number;
  removedMembers: number;
  statusChanges: number;
}

function structureOf(config: TimeConfiguration): unknown {
  return [
    config.type,
    config.fiscalYearStart?.month ?? null,
    config.fiscalYearStart?.weekday ?? null,
    config.weekStartDay,
  ];
}

async function ensureTimeDimension(
  tx: Tx,
): Promise<{ id: string; rootId: string; levelIds: string[] }> {
  const existing = await tx.query<{ id: string }>(
    `SELECT id::text FROM dimension WHERE kind = 'time'`,
  );
  let id = existing.rows[0]?.id;
  if (id === undefined) {
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO dimension (code, name, kind) VALUES ('TIME', 'Time', 'time') RETURNING id::text`,
    );
    id = inserted.rows[0]?.id ?? '';
    for (const level of TIME_LEVELS) {
      await tx.query(
        'INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, $2, $3)',
        [id, level.name, level.depth],
      );
    }
    await tx.query(`INSERT INTO member (dimension_id, code, name) VALUES ($1, 'ALL', 'All')`, [id]);
  }
  const root = await tx.query<{ id: string }>(
    'SELECT id::text FROM member WHERE dimension_id = $1 AND parent_id IS NULL',
    [id],
  );
  const levels = await tx.query<{ id: string }>(
    'SELECT id::text FROM dimension_level WHERE dimension_id = $1 ORDER BY depth',
    [id],
  );
  return { id, rootId: root.rows[0]?.id ?? '', levelIds: levels.rows.map((row) => row.id) };
}

async function structuralChangeBlockers(tx: Tx, timeDimensionId: string): Promise<BlockingData[]> {
  const blocking: BlockingData[] = [];
  const values = await tx.query<{ id: string; code: string; n: string }>(
    `SELECT m.id::text, m.code, count(*)::text AS n
       FROM planning_value pv JOIN measure m ON m.id = pv.measure_id
      GROUP BY m.id, m.code ORDER BY m.id`,
  );
  for (const row of values.rows) {
    blocking.push({
      kind: 'measure_values',
      id: row.id,
      code: row.code,
      count: Number(row.n),
      description: `measure ${row.code} has ${Number(row.n).toLocaleString('en-US')} values`,
    });
  }
  const worksheets = await tx.query<{ id: string; name: string }>(
    `SELECT w.id::text, w.name FROM worksheet w
      WHERE EXISTS (SELECT 1 FROM member p WHERE p.dimension_id = $1
                      AND p.id IN (w.horizon_start_period_id, w.horizon_end_period_id))
      ORDER BY w.id`,
    [timeDimensionId],
  );
  for (const worksheet of worksheets.rows) {
    blocking.push({
      kind: 'worksheet',
      id: worksheet.id,
      count: 1,
      description: `worksheet "${worksheet.name}" has a horizon on the current calendar`,
    });
  }
  return blocking;
}

async function insertMembers(
  tx: Tx,
  timeDimensionId: string,
  levelIds: readonly string[],
  members: readonly TimeMember[],
  rootCode: string,
): Promise<void> {
  for (const [levelIndex, levelId] of levelIds.entries()) {
    const level = members
      .filter((member) => member.levelIndex === levelIndex)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    if (level.length === 0) {
      continue;
    }
    await tx.query(
      `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order,
                           start_date, end_date, status)
       SELECT $1, t.code, t.name, p.id, $2, t.sort_order, t.start_date, t.end_date, t.status
         FROM unnest($3::text[], $4::text[], $5::text[], $6::int[], $7::date[], $8::date[], $9::text[])
              AS t(code, name, parent_code, sort_order, start_date, end_date, status)
         JOIN member p ON p.dimension_id = $1 AND p.code = t.parent_code`,
      [
        timeDimensionId,
        levelId,
        level.map((member) => member.code),
        level.map((member) => member.name),
        level.map((member) => member.parentId ?? rootCode),
        level.map((member) => member.sortOrder),
        level.map((member) => member.startDate),
        level.map((member) => member.endDate),
        level.map((member) => member.status),
      ],
    );
  }
}

/**
 * Applies a time configuration (D3, D13, D16). The calendar is generated additively: extending
 * the horizon adds periods and never changes an existing id. Changing the closed-through date
 * only re-derives period status. Changing the calendar type (or fiscal start or week start,
 * which move every period) is blocked while values or worksheet horizons exist; the horizon can
 * only grow.
 */
export async function updateTimeConfiguration(
  tx: Tx,
  input: TimeConfiguration,
): Promise<MutationOutcome<TimeConfigurationResult>> {
  const generated = generateTimeMembers(input);
  const issues = validateTime(generated);
  if (issues.length > 0) {
    throw new ModelValidationError('The time configuration produces an invalid calendar', {
      issues: issues.slice(0, 20),
    });
  }
  const previous = await loadTimeConfiguration(tx);
  const dimension = await ensureTimeDimension(tx);
  let removedMembers = 0;

  if (previous !== undefined) {
    if (JSON.stringify(structureOf(previous)) !== JSON.stringify(structureOf(input))) {
      const blocking = await structuralChangeBlockers(tx, dimension.id);
      if (blocking.length > 0) {
        throw new ModelConstraintError(
          'The calendar type, fiscal year start and week start cannot change while values or worksheet horizons exist',
          blocking,
        );
      }
      const removed = await tx.query(
        'DELETE FROM member WHERE dimension_id = $1 AND parent_id IS NOT NULL',
        [dimension.id],
      );
      removedMembers = removed.rowCount ?? 0;
    } else if (
      input.horizonStartYear > previous.horizonStartYear ||
      input.horizonEndYear < previous.horizonEndYear
    ) {
      throw new ModelConstraintError('The horizon can only be extended', [
        {
          kind: 'horizon',
          count: 1,
          description: `periods already exist for ${previous.horizonStartYear}–${previous.horizonEndYear}`,
        },
      ]);
    }
  }

  const existing = await tx.query<{ code: string; status: string | null }>(
    'SELECT code, status FROM member WHERE dimension_id = $1 AND parent_id IS NOT NULL',
    [dimension.id],
  );
  const known = new Map(existing.rows.map((row) => [row.code, row.status]));
  const missing = generated.filter((member) => !known.has(member.code));
  await insertMembers(tx, dimension.id, dimension.levelIds, missing, 'ALL');

  const changed = generated.filter(
    (member) => known.has(member.code) && known.get(member.code) !== member.status,
  );
  if (changed.length > 0) {
    await tx.query(
      `UPDATE member SET status = t.status
         FROM unnest($2::text[], $3::text[]) AS t(code, status)
        WHERE member.dimension_id = $1 AND member.code = t.code`,
      [dimension.id, changed.map((member) => member.code), changed.map((member) => member.status)],
    );
  }

  await tx.query(
    `INSERT INTO time_configuration (id, type, fiscal_year_start_month, fiscal_year_start_weekday,
                                     week_start_day, horizon_start_year, horizon_end_year,
                                     closed_through, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (id) DO UPDATE SET
       type = EXCLUDED.type,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       fiscal_year_start_weekday = EXCLUDED.fiscal_year_start_weekday,
       week_start_day = EXCLUDED.week_start_day,
       horizon_start_year = EXCLUDED.horizon_start_year,
       horizon_end_year = EXCLUDED.horizon_end_year,
       closed_through = EXCLUDED.closed_through,
       updated_at = EXCLUDED.updated_at`,
    [
      input.type,
      input.fiscalYearStart?.month ?? null,
      input.fiscalYearStart?.weekday ?? null,
      input.weekStartDay,
      input.horizonStartYear,
      input.horizonEndYear,
      input.closedThrough ?? null,
    ],
  );

  const configuration = (await loadTimeConfiguration(tx)) ?? input;
  const summary =
    previous === undefined
      ? { configuration: input, addedMembers: missing.length }
      : {
          changes: diffFields(
            previous as unknown as Record<string, unknown>,
            configuration as unknown as Record<string, unknown>,
          ),
          addedMembers: missing.length,
          removedMembers,
          statusChanges: changed.length,
        };
  const unchanged =
    previous !== undefined &&
    missing.length === 0 &&
    changed.length === 0 &&
    removedMembers === 0 &&
    Object.keys(
      diffFields(
        previous as unknown as Record<string, unknown>,
        configuration as unknown as Record<string, unknown>,
      ),
    ).length === 0;
  return {
    result: {
      configuration,
      addedMembers: missing.length,
      removedMembers,
      statusChanges: changed.length,
    },
    changes: unchanged
      ? []
      : [
          {
            entity: 'time_configuration',
            entityId: '1',
            action: previous === undefined ? 'create' : 'update',
            summary,
          },
        ],
  };
}
