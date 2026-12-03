import type pg from 'pg';
import { translateDatabaseError } from './errors';

/** What the model operations need from a database connection inside a transaction. */
export interface Tx {
  query<Row extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<Row>>;
}

export type ChangeAction = 'create' | 'update' | 'delete' | 'copy' | 'generate';

/** One row of the model change log. */
export interface ChangeEntry {
  entity: string;
  entityId: string | null;
  action: ChangeAction;
  summary: Record<string, unknown>;
}

export interface MutationOutcome<T> {
  result: T;
  changes: ChangeEntry[];
}

/** Receives a request for a fresh cube snapshot after a model change commits (tech spec §15.2, #43). */
export interface SnapshotRequester {
  requestSnapshot(request: { modelVersion: number; reason: string }): Promise<void> | void;
}

export interface ModelServiceOptions {
  /** Called after each committed change. Defaults to doing nothing until the snapshot writer (#43) exists. */
  snapshots?: SnapshotRequester;
  /** True when `name` is registered in the aggregator registry (`custom` rules). */
  isCustomAggregatorRegistered?: (name: string) => boolean;
  /** Receives failures of the post-commit snapshot request; they never fail the change. */
  onSnapshotError?: (error: unknown) => void;
}

export interface Mutated<T> {
  data: T;
  modelVersion: number;
}

/**
 * Runs one model change in a transaction (tech spec §4.5): serialises model changes by locking
 * the `model_version` row, runs `work`, increments `model_version`, writes the change log, and
 * commits. Nothing is incremented or logged when `work` throws or changes nothing.
 */
export async function runMutation<T>(
  pool: pg.Pool,
  actor: string,
  work: (tx: Tx) => Promise<MutationOutcome<T>>,
): Promise<{ data: T; modelVersion: number; changed: boolean }> {
  const client = await pool.connect();
  let discard: Error | undefined;
  try {
    await client.query('BEGIN');
    const locked = await client.query<{ version: string }>(
      'SELECT version::text AS version FROM model_version WHERE id = 1 FOR UPDATE',
    );
    const current = Number(locked.rows[0]?.version ?? '0');
    const { result, changes } = await work(client);
    let modelVersion = current;
    if (changes.length > 0) {
      const bumped = await client.query<{ version: string }>(
        'UPDATE model_version SET version = version + 1 WHERE id = 1 RETURNING version::text AS version',
      );
      modelVersion = Number(bumped.rows[0]?.version ?? current + 1);
      for (const change of changes) {
        await client.query(
          `INSERT INTO model_change (model_version, "user", entity, entity_id, action, summary)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            modelVersion,
            actor,
            change.entity,
            change.entityId,
            change.action,
            JSON.stringify(change.summary),
          ],
        );
      }
    }
    await client.query('COMMIT');
    return { data: result, modelVersion, changed: changes.length > 0 };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // The original error is the useful one; a connection that cannot roll back is discarded.
      discard = rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
    }
    throw translateDatabaseError(error);
  } finally {
    client.release(discard);
  }
}

/** `{ field: { from, to } }` for the fields whose value differs. Used for change log summaries. */
export function diffFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      changes[key] = { from: before[key] ?? null, to: after[key] ?? null };
    }
  }
  return changes;
}
