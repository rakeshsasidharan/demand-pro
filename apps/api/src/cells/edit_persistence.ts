import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type pg from 'pg';
import copyStreams from 'pg-copy-streams';
import { csvRow } from '../import/csv';

/** A base cell to write, by database ids. A null value stores "no data". */
export interface PersistedCell {
  readonly measureId: string;
  readonly intersectionId: string;
  readonly periodId: string;
  readonly value: number | null;
}

/** Rows of CSV sent to `COPY` per stream write. */
const COPY_CHUNK_ROWS = 5000;

/** One audit row: a user edit, however many leaves it touched. */
export interface EditAuditRow {
  readonly measureId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly oldAggregate: number | null;
  readonly newAggregate: number | null;
  readonly method: string;
  readonly factor: number | null;
  readonly leafCount: number;
  /** Held leaves in scope that were left alone (D23). */
  readonly heldCount: number;
  readonly reasonCode: string | null;
  readonly note: string | null;
}

export interface WriteContext {
  readonly scenarioId: string;
  /** The `scenario_version` the written rows are stamped with. */
  readonly version: number;
  readonly user: string | undefined;
}

/**
 * Writes base cells the way tech spec §7.2 describes: the new values go into a temporary table
 * with `COPY`, `planning_value` is updated from it, and the rows that do not exist yet (the
 * equal fallback creates them) are inserted. Runs inside the edit transaction.
 */
export async function writePlanningValues(
  client: pg.PoolClient,
  context: WriteContext,
  cells: readonly PersistedCell[],
): Promise<void> {
  if (cells.length === 0) {
    return;
  }
  await client.query(
    `CREATE TEMP TABLE edit_cells (
       measure_id bigint NOT NULL, intersection_id bigint NOT NULL,
       period_id bigint NOT NULL, value numeric(18, 6)
     ) ON COMMIT DROP`,
  );
  // Lines are handed to the stream in chunks: one stream write per cell would dominate the cost.
  async function* chunks(): AsyncGenerator<string> {
    let chunk: string[] = [];
    for (const cell of cells) {
      chunk.push(csvRow([cell.measureId, cell.intersectionId, cell.periodId, cell.value]));
      if (chunk.length === COPY_CHUNK_ROWS) {
        yield `${chunk.join('\n')}\n`;
        chunk = [];
      }
    }
    if (chunk.length > 0) {
      yield `${chunk.join('\n')}\n`;
    }
  }
  await pipeline(
    Readable.from(chunks()),
    client.query(
      copyStreams.from(
        'COPY edit_cells (measure_id, intersection_id, period_id, value) FROM STDIN WITH (FORMAT csv)',
      ),
    ),
  );
  // A temporary table has no statistics: without them the planner scans all of planning_value
  // even to write one cell.
  await client.query('ANALYZE edit_cells');
  const updated = await client.query(
    `UPDATE planning_value pv
        SET value = e.value, version = $2, updated_at = now(), updated_by = $3
       FROM edit_cells e
      WHERE pv.scenario_id = $1 AND pv.measure_id = e.measure_id
        AND pv.intersection_id = e.intersection_id AND pv.period_id = e.period_id`,
    [context.scenarioId, context.version, context.user ?? null],
  );
  if (updated.rowCount === cells.length) {
    // Every cell already had a row (the usual case): nothing to insert.
    return;
  }
  await client.query(
    `INSERT INTO planning_value
            (scenario_id, measure_id, intersection_id, period_id, value, version, updated_by)
     SELECT $1, e.measure_id, e.intersection_id, e.period_id, e.value, $2, $3
       FROM edit_cells e
      WHERE NOT EXISTS (
            SELECT 1 FROM planning_value pv
             WHERE pv.scenario_id = $1 AND pv.measure_id = e.measure_id
               AND pv.intersection_id = e.intersection_id AND pv.period_id = e.period_id)`,
    [context.scenarioId, context.version, context.user ?? null],
  );
}

/** Records one `edit_operation` row per applied edit, in a single statement. */
export async function writeAuditRows(
  client: pg.PoolClient,
  scenarioId: string,
  source: 'ui' | 'paste',
  user: string | undefined,
  rows: readonly EditAuditRow[],
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  await client.query(
    `INSERT INTO edit_operation
            (scenario_id, measure_id, scope, old_aggregate, new_aggregate, method, factor,
             leaf_count, held_count, reason_code, note, source, "user")
     SELECT $1, t.measure_id, t.scope::jsonb, t.old_aggregate, t.new_aggregate, t.method,
            t.factor, t.leaf_count, t.held_count, t.reason_code, t.note, $2, $3
       FROM unnest($4::bigint[], $5::text[], $6::numeric[], $7::numeric[], $8::text[],
                   $9::numeric[], $10::int[], $11::int[], $12::text[], $13::text[])
            AS t(measure_id, scope, old_aggregate, new_aggregate, method, factor, leaf_count,
                 held_count, reason_code, note)`,
    [
      scenarioId,
      source,
      user ?? null,
      rows.map((row) => row.measureId),
      rows.map((row) => JSON.stringify(row.scope)),
      rows.map((row) => row.oldAggregate),
      rows.map((row) => row.newAggregate),
      rows.map((row) => row.method),
      rows.map((row) => row.factor),
      rows.map((row) => row.leafCount),
      rows.map((row) => row.heldCount),
      rows.map((row) => row.reasonCode),
      rows.map((row) => row.note),
    ],
  );
}
