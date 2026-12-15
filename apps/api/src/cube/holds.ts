import type pg from 'pg';
import type { CubeStructure } from './structure';

/** Anything that runs a parameterised query: a pool or a checked-out client. */
interface HoldReader {
  query<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

/**
 * Reads the held leaf cells of a scenario (D23), by measure id, in the cube's coordinates.
 * Holds of intersections or weeks the cube does not know belong to a newer model version, which
 * reloads the cube, so they are skipped. `measureIds` limits the result to the cube's measures;
 * `weekOfPeriod` maps a week member id to its week index.
 */
export async function readHolds(
  db: HoldReader,
  scenarioId: string | number,
  structure: CubeStructure,
  measureIds: ReadonlySet<string>,
  weekOfPeriod: ReadonlyMap<string, number>,
): Promise<Map<string, Array<{ row: number; week: number }>>> {
  const result = await db.query<{ measure_id: string; intersection_id: string; period_id: string }>(
    `SELECT measure_id::text, intersection_id::text, period_id::text FROM cell_hold
      WHERE scenario_id = $1 ORDER BY measure_id, intersection_id, period_id`,
    [scenarioId],
  );
  const holds = new Map<string, Array<{ row: number; week: number }>>();
  for (const row of result.rows) {
    const rowIndex = structure.rowOf.get(row.intersection_id);
    const week = weekOfPeriod.get(row.period_id);
    if (rowIndex === undefined || week === undefined || !measureIds.has(row.measure_id)) {
      continue;
    }
    const cells = holds.get(row.measure_id) ?? [];
    cells.push({ row: rowIndex, week });
    holds.set(row.measure_id, cells);
  }
  return holds;
}
