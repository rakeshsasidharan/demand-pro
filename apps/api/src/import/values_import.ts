import type pg from 'pg';
import { type CubeInfo, mapDimensionColumns } from './intersections_import';
import { type IssueLog } from './report';
import { type CsvSource } from './source';
import { copyInto, counting, runCheck, textArrayLiteral, type StagedRow } from './staging';
import { tableRows } from './table';

/** numeric(18,6): up to 12 whole digits and 6 decimals. */
const DECIMAL = /^-?\d{1,12}(\.\d{1,6})?$/;
const KEY_COLUMNS = ['scenario_code', 'measure_code'] as const;

export interface ValuesImportOptions {
  readonly user?: string | undefined;
}

export interface ValuesImportResult {
  readonly stats: Record<string, number>;
  readonly scenarioVersions: Record<string, number>;
  readonly changed: boolean;
}

interface WeekRow {
  readonly id: string;
  readonly code: string;
  readonly is_leaf: boolean;
  readonly status: string | null;
}

/**
 * Stages, validates and merges a values matrix (one row per scenario, measure and
 * intersection; one column per week). Empty cells carry no data and are skipped: they neither
 * create a value nor clear an existing one. Closed weeks are written like any other (D13) and
 * counted in the audit row. Every scenario that changes moves up one version.
 */
export async function runValuesImport(
  client: pg.PoolClient,
  cube: CubeInfo,
  source: CsvSource,
  log: IssueLog,
  options: ValuesImportOptions,
): Promise<ValuesImportResult> {
  await client.query(`
    CREATE TEMP TABLE stage_value (
      row_no integer NOT NULL, scenario_code text NOT NULL, measure_code text NOT NULL,
      codes text[] NOT NULL, vals numeric[] NOT NULL
    ) ON COMMIT DROP`);
  await client.query(`
    CREATE TEMP TABLE stage_week (
      ord integer PRIMARY KEY, period_id bigint NOT NULL, code text NOT NULL,
      closed boolean NOT NULL, start_date date
    ) ON COMMIT DROP`);

  let order: number[] = [];
  let weekCodes: string[] = [];
  const dimensionCount = cube.dimensionCodes.length;
  const keyCount = KEY_COLUMNS.length + dimensionCount;

  const rows = tableRows<{ scenario: string; measure: string; codes: string[]; cells: string[] }>(
    source,
    (columns) => {
      if (columns[0] !== KEY_COLUMNS[0] || columns[1] !== KEY_COLUMNS[1]) {
        return `expected the columns ${KEY_COLUMNS.join(', ')}, then ${cube.dimensionCodes.join(', ')}, then one column per week`;
      }
      const mapped = mapDimensionColumns(columns, KEY_COLUMNS.length, cube.dimensionCodes);
      if ('error' in mapped) {
        return mapped.error;
      }
      order = mapped.order;
      weekCodes = columns.slice(keyCount);
      if (weekCodes.length === 0) {
        return 'the file has no week columns';
      }
      const duplicate = weekCodes.find((code, index) => weekCodes.indexOf(code) !== index);
      if (duplicate !== undefined) {
        return `week column "${duplicate}" appears more than once`;
      }
      return undefined;
    },
    (columns) => columns.length,
    log,
    (fields) => {
      const [scenario = '', measure = ''] = fields;
      if (scenario.trim() === '' || measure.trim() === '') {
        return { error: 'scenario_code and measure_code are required' };
      }
      const codes = order.map((index) => fields[KEY_COLUMNS.length + index] ?? '');
      const empty = codes.findIndex((code) => code.trim() === '');
      if (empty !== -1) {
        return { error: `${cube.dimensionCodes[empty] ?? 'member'} is empty` };
      }
      const cells: string[] = [];
      for (let index = keyCount; index < fields.length; index += 1) {
        const cell = (fields[index] ?? '').trim();
        if (cell === '') {
          cells.push('NULL');
        } else if (DECIMAL.test(cell)) {
          cells.push(cell);
        } else {
          return {
            error: `${weekCodes[index - keyCount] ?? 'week'}: "${cell}" is not a decimal number (up to 12 whole digits and 6 decimals)`,
          };
        }
      }
      return { value: { scenario, measure, codes, cells } };
    },
  );
  async function* staged(): AsyncGenerator<StagedRow> {
    for await (const { row, value } of rows) {
      yield [
        row,
        value.scenario,
        value.measure,
        textArrayLiteral(value.codes),
        `{${value.cells.join(',')}}`,
      ];
    }
  }
  const counter = { rows: 0 };
  await copyInto(
    client,
    'stage_value',
    ['row_no', 'scenario_code', 'measure_code', 'codes', 'vals'],
    counting(staged(), counter),
  );
  const stats: Record<string, number> = { rows: counter.rows, weekColumns: weekCodes.length };
  if (log.hasIssues) {
    return { stats, scenarioVersions: {}, changed: false };
  }

  if (!(await stageWeeks(client, weekCodes, source.name, log))) {
    return { stats, scenarioVersions: {}, changed: false };
  }
  await validateValues(client, cube, log, source.name);
  if (log.hasIssues) {
    return { stats, scenarioVersions: {}, changed: false };
  }
  return mergeValues(client, cube, source.name, stats, options);
}

/** Resolves the week columns to time members; false when a column is not a week. */
async function stageWeeks(
  client: pg.PoolClient,
  weekCodes: readonly string[],
  file: string,
  log: IssueLog,
): Promise<boolean> {
  const found = await client.query<WeekRow>(
    `SELECT m.id, m.code, m.is_leaf, m.status
       FROM member m JOIN dimension d ON d.id = m.dimension_id
      WHERE d.kind = 'time' AND m.code = ANY($1::text[])`,
    [weekCodes],
  );
  const byCode = new Map(found.rows.map((row) => [row.code, row]));
  let valid = true;
  for (const code of weekCodes) {
    const week = byCode.get(code);
    if (week === undefined) {
      log.add({
        file,
        row: 1,
        column: code,
        reason: `unknown period "${code}": it is not in the time dimension`,
      });
      valid = false;
    } else if (!week.is_leaf) {
      log.add({
        file,
        row: 1,
        column: code,
        reason: `"${code}" is not a week: values are stored per week`,
      });
      valid = false;
    }
  }
  if (!valid) {
    return false;
  }
  await client.query(
    `INSERT INTO stage_week (ord, period_id, code, closed, start_date)
     SELECT u.ord, m.id, m.code, m.status = 'closed', m.start_date
       FROM unnest($1::text[]) WITH ORDINALITY u(code, ord)
       JOIN member m ON m.code = u.code
       JOIN dimension d ON d.id = m.dimension_id AND d.kind = 'time'`,
    [weekCodes],
  );
  return true;
}

async function validateValues(
  client: pg.PoolClient,
  cube: CubeInfo,
  log: IssueLog,
  file: string,
): Promise<void> {
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'scenario_code' AS col,
            CASE WHEN sc.id IS NULL THEN 'unknown scenario code "' || s.scenario_code || '"'
                 ELSE 'scenario "' || s.scenario_code || '" is archived' END AS reason
       FROM stage_value s LEFT JOIN scenario sc ON sc.code = s.scenario_code
      WHERE sc.id IS NULL OR sc.status <> 'active' ORDER BY s.row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, 'measure_code' AS col,
            CASE WHEN m.id IS NULL THEN 'unknown measure code "' || s.measure_code || '"'
                 ELSE 'measure "' || s.measure_code || '" does not belong to cube "' || $2::text || '"' END AS reason
       FROM stage_value s LEFT JOIN measure m ON m.code = s.measure_code
      WHERE m.id IS NULL OR m.cube_id <> $1 ORDER BY s.row_no LIMIT $LIMIT`,
    [cube.id, cube.code],
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, d.code AS col,
            'unknown member code "' || u.code || '" in dimension "' || d.code || '"' AS reason
       FROM stage_value s
       CROSS JOIN LATERAL unnest(s.codes) WITH ORDINALITY u(code, pos)
       JOIN cube_dimension cd ON cd.cube_id = $1 AND cd.position = u.pos - 1
       JOIN dimension d ON d.id = cd.dimension_id
       LEFT JOIN member m ON m.dimension_id = d.id AND m.code = u.code
      WHERE m.id IS NULL ORDER BY s.row_no, u.pos LIMIT $LIMIT`,
    [cube.id],
  );
  if (log.hasIssues) {
    return;
  }
  await client.query(
    `CREATE TEMP TABLE stage_resolved_value ON COMMIT DROP AS
     SELECT s.row_no, sc.id AS scenario_id, m.id AS measure_id, i.id AS intersection_id, s.vals,
            s.codes
       FROM stage_value s
       JOIN scenario sc ON sc.code = s.scenario_code
       JOIN measure m ON m.code = s.measure_code
       LEFT JOIN intersection i ON i.cube_id = $1 AND i.member_ids = ARRAY(
              SELECT mm.id FROM unnest(s.codes) WITH ORDINALITY u(code, pos)
                JOIN cube_dimension cd ON cd.cube_id = $1 AND cd.position = u.pos - 1
                JOIN member mm ON mm.dimension_id = cd.dimension_id AND mm.code = u.code
               ORDER BY u.pos)`,
    [cube.id],
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, row_no, NULL::text AS col,
            'no intersection for (' || array_to_string(codes, ', ') || '): import the intersections first' AS reason
       FROM stage_resolved_value WHERE intersection_id IS NULL ORDER BY row_no LIMIT $LIMIT`,
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, row_no, NULL::text AS col, 'duplicate of row ' || first_row AS reason
       FROM (SELECT r.row_no, min(r.row_no) OVER (PARTITION BY r.scenario_id, r.measure_id, r.intersection_id) AS first_row
               FROM stage_resolved_value r) t
      WHERE row_no <> first_row ORDER BY row_no LIMIT $LIMIT`,
  );
}

async function mergeValues(
  client: pg.PoolClient,
  cube: CubeInfo,
  file: string,
  stats: Record<string, number>,
  options: ValuesImportOptions,
): Promise<ValuesImportResult> {
  // Serialise with edits and other imports on the same scenarios.
  await client.query(
    `SELECT 1 FROM scenario_version
      WHERE scenario_id IN (SELECT DISTINCT scenario_id FROM stage_resolved_value)
      ORDER BY scenario_id FOR UPDATE`,
  );
  // Only cells that differ from what is stored are written, so a repeated import is a no-op.
  await client.query(
    `CREATE TEMP TABLE stage_change ON COMMIT DROP AS
     SELECT r.scenario_id, r.measure_id, r.intersection_id, w.period_id, w.code AS period_code,
            w.start_date, w.closed, u.v AS new_value, pv.value AS old_value,
            (pv.scenario_id IS NULL) AS is_new
       FROM stage_resolved_value r
       CROSS JOIN LATERAL unnest(r.vals) WITH ORDINALITY u(v, ord)
       JOIN stage_week w ON w.ord = u.ord
       LEFT JOIN planning_value pv ON pv.scenario_id = r.scenario_id AND pv.measure_id = r.measure_id
            AND pv.intersection_id = r.intersection_id AND pv.period_id = w.period_id
      WHERE u.v IS NOT NULL AND pv.value IS DISTINCT FROM u.v`,
  );
  const cells = await client.query<{ non_empty: string }>(
    `SELECT count(*) AS non_empty FROM stage_resolved_value r, unnest(r.vals) v WHERE v IS NOT NULL`,
  );
  const changeCounts = await client.query<{
    changed: string;
    created: string;
    closed: string;
  }>(
    `SELECT count(*) AS changed, count(*) FILTER (WHERE is_new) AS created,
            count(*) FILTER (WHERE closed) AS closed FROM stage_change`,
  );
  const nonEmpty = Number(cells.rows[0]?.non_empty ?? 0);
  const changed = Number(changeCounts.rows[0]?.changed ?? 0);
  const created = Number(changeCounts.rows[0]?.created ?? 0);
  const closed = Number(changeCounts.rows[0]?.closed ?? 0);
  const merged = {
    ...stats,
    cellsInFile: nonEmpty,
    cellsCreated: created,
    cellsUpdated: changed - created,
    cellsUnchanged: nonEmpty - changed,
    closedPeriodCellsWritten: closed,
  };
  if (changed === 0) {
    return { stats: merged, scenarioVersions: {}, changed: false };
  }

  const versions = await client.query<{ code: string; version: string; scenario_id: string }>(
    `UPDATE scenario_version sv SET version = sv.version + 1
      FROM scenario sc
      WHERE sc.id = sv.scenario_id AND sv.scenario_id IN (SELECT DISTINCT scenario_id FROM stage_change)
      RETURNING sc.code, sv.version, sv.scenario_id`,
  );
  await client.query(
    `CREATE TEMP TABLE stage_version (scenario_id bigint PRIMARY KEY, version bigint NOT NULL) ON COMMIT DROP`,
  );
  for (const row of versions.rows) {
    await client.query('INSERT INTO stage_version (scenario_id, version) VALUES ($1, $2)', [
      row.scenario_id,
      row.version,
    ]);
  }
  const user = options.user ?? null;
  await client.query(
    `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version, updated_by)
     SELECT c.scenario_id, c.measure_id, c.intersection_id, c.period_id, c.new_value, v.version, $1
       FROM stage_change c JOIN stage_version v ON v.scenario_id = c.scenario_id
     ON CONFLICT (scenario_id, measure_id, intersection_id, period_id) DO UPDATE
        SET value = EXCLUDED.value, version = EXCLUDED.version, updated_at = now(),
            updated_by = EXCLUDED.updated_by`,
    [user],
  );
  // One audit row per scenario and measure: this is how late-arriving actuals are traced.
  await client.query(
    `INSERT INTO edit_operation (scenario_id, measure_id, scope, old_aggregate, new_aggregate, method, factor, leaf_count, source, "user")
     SELECT c.scenario_id, c.measure_id,
            jsonb_build_object('import', true, 'cube', $1::text, 'file', $2::text,
                               'fromPeriod', (array_agg(c.period_code ORDER BY c.start_date, c.period_code))[1],
                               'toPeriod', (array_agg(c.period_code ORDER BY c.start_date DESC, c.period_code DESC))[1],
                               'closedPeriodCells', count(*) FILTER (WHERE c.closed)),
            CASE WHEN m.aggregation->>'default' = 'sum' AND abs(sum(coalesce(c.old_value, 0))) < 1e12 THEN sum(coalesce(c.old_value, 0)) END,
            CASE WHEN m.aggregation->>'default' = 'sum' AND abs(sum(c.new_value)) < 1e12 THEN sum(c.new_value) END,
            'set', NULL, count(*)::integer, 'import', $3
       FROM stage_change c JOIN measure m ON m.id = c.measure_id
      GROUP BY c.scenario_id, c.measure_id, m.aggregation`,
    [cube.code, file, user],
  );
  return {
    stats: merged,
    scenarioVersions: Object.fromEntries(
      versions.rows.map((row) => [row.code, Number(row.version)]),
    ),
    changed: true,
  };
}
