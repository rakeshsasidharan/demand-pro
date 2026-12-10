import type pg from 'pg';
import { ImportError, type IssueLog } from './report';
import { type CsvSource } from './source';
import { copyInto, counting, runCheck, textArrayLiteral, type StagedRow } from './staging';
import { tableRows } from './table';

export interface CubeInfo {
  readonly id: number;
  readonly code: string;
  /** Dimension codes in cube order. */
  readonly dimensionCodes: readonly string[];
}

export async function loadCube(client: pg.PoolClient, cubeCode: string): Promise<CubeInfo> {
  const cube = await client.query<{ id: string }>('SELECT id FROM cube WHERE code = $1', [
    cubeCode,
  ]);
  const id = cube.rows[0]?.id;
  if (id === undefined) {
    throw new ImportError(`unknown cube "${cubeCode}"`);
  }
  const dimensions = await client.query<{ code: string }>(
    `SELECT d.code FROM cube_dimension cd JOIN dimension d ON d.id = cd.dimension_id
      WHERE cd.cube_id = $1 ORDER BY cd.position`,
    [id],
  );
  return { id: Number(id), code: cubeCode, dimensionCodes: dimensions.rows.map((row) => row.code) };
}

/**
 * Maps header columns to cube positions: `order[i]` is the index within `columns` of the cube
 * dimension at position i. Returns a message when the dimension columns do not match the cube.
 */
export function mapDimensionColumns(
  columns: readonly string[],
  offset: number,
  dimensionCodes: readonly string[],
): { order: number[] } | { error: string } {
  const present = columns.slice(offset, offset + dimensionCodes.length);
  const order = dimensionCodes.map((code) => present.indexOf(code));
  if (order.some((index) => index === -1) || present.length !== dimensionCodes.length) {
    return {
      error: `expected one column per cube dimension (${dimensionCodes.join(', ')}), found ${present.join(', ')}`,
    };
  }
  return { order };
}

export interface IntersectionsImportResult {
  readonly stats: Record<string, number>;
  readonly changed: boolean;
}

/**
 * Stages, validates and merges the intersections of one cube. Re-importing an intersection
 * that exists is not an error and changes nothing.
 */
export async function runIntersectionsImport(
  client: pg.PoolClient,
  cube: CubeInfo,
  source: CsvSource,
  log: IssueLog,
): Promise<IntersectionsImportResult> {
  await client.query(`
    CREATE TEMP TABLE stage_intersection (row_no integer NOT NULL, codes text[] NOT NULL) ON COMMIT DROP`);
  let order: number[] = [];
  const rows = tableRows<string[]>(
    source,
    (columns) => {
      const mapped = mapDimensionColumns(columns, 0, cube.dimensionCodes);
      if ('error' in mapped) {
        return mapped.error;
      }
      order = mapped.order;
      return undefined;
    },
    () => cube.dimensionCodes.length,
    log,
    (fields) => {
      const codes = order.map((index) => fields[index] ?? '');
      const empty = codes.findIndex((code) => code.trim() === '');
      if (empty !== -1) {
        return { error: `${cube.dimensionCodes[empty] ?? 'member'} is empty` };
      }
      return { value: codes };
    },
  );
  async function* staged(): AsyncGenerator<StagedRow> {
    for await (const { row, value } of rows) {
      yield [row, textArrayLiteral(value)];
    }
  }
  const counter = { rows: 0 };
  await copyInto(client, 'stage_intersection', ['row_no', 'codes'], counting(staged(), counter));
  const stats: Record<string, number> = { rows: counter.rows };
  if (log.hasIssues) {
    return { stats, changed: false };
  }

  await validateIntersections(client, cube, log, source.name);
  if (log.hasIssues) {
    return { stats, changed: false };
  }

  await client.query(
    `CREATE TEMP TABLE stage_resolved_intersection ON COMMIT DROP AS
     SELECT s.row_no, ARRAY(
              SELECT m.id FROM unnest(s.codes) WITH ORDINALITY u(code, pos)
                JOIN cube_dimension cd ON cd.cube_id = $1 AND cd.position = u.pos - 1
                JOIN member m ON m.dimension_id = cd.dimension_id AND m.code = u.code
               ORDER BY u.pos) AS member_ids
       FROM stage_intersection s`,
    [cube.id],
  );
  const created = await client.query(
    `INSERT INTO intersection (cube_id, member_ids)
     SELECT $1, r.member_ids FROM stage_resolved_intersection r ORDER BY r.row_no
     ON CONFLICT (cube_id, member_ids) DO NOTHING`,
    [cube.id],
  );
  const createdCount = created.rowCount ?? 0;
  return {
    stats: {
      ...stats,
      intersectionsCreated: createdCount,
      intersectionsExisting: counter.rows - createdCount,
    },
    changed: createdCount > 0,
  };
}

async function validateIntersections(
  client: pg.PoolClient,
  cube: CubeInfo,
  log: IssueLog,
  file: string,
): Promise<void> {
  // Unknown codes, system roots and non-leaf members, one finding per offending cell.
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, s.row_no, d.code AS col,
            CASE WHEN m.id IS NULL THEN 'unknown member code "' || u.code || '" in dimension "' || d.code || '"'
                 WHEN m.parent_id IS NULL THEN '"' || u.code || '" is the system root of "' || d.code || '" and cannot be part of an intersection'
                 ELSE 'member "' || u.code || '" of "' || d.code || '" is not a leaf member: intersections use leaf members only' END AS reason
       FROM stage_intersection s
       CROSS JOIN LATERAL unnest(s.codes) WITH ORDINALITY u(code, pos)
       JOIN cube_dimension cd ON cd.cube_id = $1 AND cd.position = u.pos - 1
       JOIN dimension d ON d.id = cd.dimension_id
       LEFT JOIN member m ON m.dimension_id = d.id AND m.code = u.code
      WHERE m.id IS NULL OR m.parent_id IS NULL
         OR EXISTS (SELECT 1 FROM member c WHERE c.parent_id = m.id)
      ORDER BY s.row_no, u.pos LIMIT $LIMIT`,
    [cube.id],
  );
  await runCheck(
    client,
    log,
    file,
    `SELECT count(*) OVER () AS total, row_no, NULL::text AS col,
            'duplicate of row ' || first_row AS reason
       FROM (SELECT s.row_no, min(s.row_no) OVER (PARTITION BY s.codes) AS first_row FROM stage_intersection s) t
      WHERE row_no <> first_row ORDER BY row_no LIMIT $LIMIT`,
  );
}
