import type pg from 'pg';
import type { CellEdit } from '../cube/scenario_cube';
import { readHolds } from '../cube/holds';
import type { LoadedCube } from '../cube/load_from_db';

/** A pool or a checked-out client: anything that runs a parameterised query. */
export interface Queryable {
  query<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

/** Rows fetched per round trip while catching up, so a long burst of edits stays bounded. */
export const CATCH_UP_PAGE_ROWS = 50_000;

export interface CatchUpResult {
  /** Rows of `planning_value` applied to the cube. */
  readonly applied: number;
  /** The cube's `scenario_version` after catching up. */
  readonly version: number;
}

/** The cube is ahead of the database, as after a restore: it cannot be caught up, only rebuilt. */
export class CubeAheadOfDatabaseError extends Error {
  public constructor(cubeVersion: number, databaseVersion: number) {
    super(
      `the cube is at scenario version ${cubeVersion} but the database is at ${databaseVersion}`,
    );
    this.name = 'CubeAheadOfDatabaseError';
  }
}

/**
 * Applies the rows whose `version` is newer than the cube's (tech spec §6.4, §15.2). Reads
 * `scenario_version` once and applies the rows up to it, in pages ordered by version, so a
 * commit that lands halfway is picked up by the next call and nothing is applied twice.
 *
 * Inside the edit transaction (#18) pass the transaction's client after taking the advisory
 * lock: no other writer can commit then, so the cube ends up exactly at the locked state.
 */
export async function catchUpCube(
  db: Queryable,
  loaded: LoadedCube,
  weekOfPeriod: ReadonlyMap<string, number>,
  scenarioId: string | number,
  pageRows: number = CATCH_UP_PAGE_ROWS,
): Promise<CatchUpResult> {
  const current = await db.query<{ version: string; holds_version: string }>(
    'SELECT version, holds_version FROM scenario_version WHERE scenario_id = $1',
    [scenarioId],
  );
  const row = current.rows[0];
  if (row === undefined) {
    throw new RangeError(`unknown scenario ${scenarioId}`);
  }
  const target = Number(row.version);
  const holdsVersion = Number(row.holds_version);
  const { cube, structure } = loaded;
  if (target < cube.version) {
    throw new CubeAheadOfDatabaseError(cube.version, target);
  }
  if (target === cube.version) {
    return { applied: 0, version: cube.version };
  }
  // Holds are not versioned rows (a release deletes one), so when they changed the whole set is
  // read again. Read after the version, so a hold that commits in between is only seen sooner.
  if (holdsVersion > cube.holdsVersion) {
    cube.replaceHolds(
      await readHolds(
        db,
        scenarioId,
        structure,
        new Set(loaded.measures.map((measure) => measure.id)),
        weekOfPeriod,
      ),
    );
    cube.holdsVersion = holdsVersion;
  }

  let applied = 0;
  // Keyset cursor. Ids are positive, so (version + 1, 0, 0, 0) sorts before every row newer
  // than the cube, and the tuple comparison alone selects the rest and uses
  // planning_value_scenario_version_idx.
  let cursor = { version: cube.version + 1, measure: '0', intersection: '0', period: '0' };
  for (;;) {
    const page = await db.query<{
      measure_id: string;
      intersection_id: string;
      period_id: string;
      value: string | null;
      version: string;
    }>(
      `SELECT measure_id, intersection_id, period_id, value, version FROM planning_value
        WHERE scenario_id = $1 AND version <= $2
          AND (version, measure_id, intersection_id, period_id) > ($3::bigint, $4::bigint, $5::bigint, $6::bigint)
        ORDER BY version, measure_id, intersection_id, period_id
        LIMIT $7`,
      [
        scenarioId,
        target,
        cursor.version,
        cursor.measure,
        cursor.intersection,
        cursor.period,
        pageRows,
      ],
    );
    const edits: CellEdit[] = [];
    for (const change of page.rows) {
      const rowIndex = structure.rowOf.get(change.intersection_id);
      const week = weekOfPeriod.get(change.period_id);
      // Rows of intersections or weeks the cube does not know belong to a newer model
      // version; the model version check reloads the cube, so they are skipped here.
      if (rowIndex === undefined || week === undefined || !loaded.values.has(change.measure_id)) {
        continue;
      }
      edits.push({
        measureId: change.measure_id,
        row: rowIndex,
        week,
        value: change.value === null ? null : Number(change.value),
      });
    }
    cube.applyEdits(edits);
    applied += page.rows.length;
    const last = page.rows[page.rows.length - 1];
    if (last === undefined || page.rows.length < pageRows) {
      break;
    }
    cursor = {
      version: Number(last.version),
      measure: last.measure_id,
      intersection: last.intersection_id,
      period: last.period_id,
    };
  }
  cube.version = target;
  return { applied, version: target };
}
