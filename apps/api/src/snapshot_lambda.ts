import type { S3Event } from 'aws-lambda';
import type pg from 'pg';
import { createIamPool, readIamDatabaseConfig } from './db/iam_pool';
import { parseSnapshotRequestKey, type SnapshotTarget } from './snapshot/snapshot_format';
import { writeSnapshot, type SnapshotWriteResult } from './snapshot/snapshot_service';
import { createSnapshotStore, type SnapshotStore } from './snapshot/snapshot_store';

export interface SnapshotLambdaDependencies {
  readonly pool: pg.Pool;
  readonly store: SnapshotStore;
  readonly log?: (line: string) => void;
}

export interface SnapshotBatchResult {
  readonly written: ReadonlyArray<SnapshotWriteResult & SnapshotTarget>;
  /** Marker keys that did not name a cube and scenario, skipped. */
  readonly ignored: readonly string[];
}

/** S3 URL-encodes object keys in events: spaces become `+`, other bytes `%XX`. */
function decodeKey(raw: string): string {
  return decodeURIComponent(raw.replace(/\+/g, ' '));
}

/**
 * Handles the S3 `ObjectCreated` events on `snapshot-requests/` (tech spec §15.2). Markers
 * for the same cube × scenario collapse into one snapshot. Every target is attempted; if any
 * fails the function throws afterwards, so Lambda's asynchronous retry runs the batch again
 * (a snapshot that already exists is skipped by the conditional write, so retries are cheap).
 */
export async function processSnapshotRequests(
  event: S3Event,
  deps: SnapshotLambdaDependencies,
): Promise<SnapshotBatchResult> {
  const targets = new Map<string, SnapshotTarget>();
  const ignored: string[] = [];
  for (const record of event.Records) {
    const key = decodeKey(record.s3.object.key);
    const target = parseSnapshotRequestKey(key);
    if (target === undefined) {
      ignored.push(key);
      continue;
    }
    targets.set(`${target.cubeId}:${target.scenarioId}`, target);
  }
  const written: Array<SnapshotWriteResult & SnapshotTarget> = [];
  const failures: unknown[] = [];
  for (const target of targets.values()) {
    try {
      const result = await writeSnapshot(deps.pool, deps.store, target);
      written.push({ ...result, ...target });
      deps.log?.(JSON.stringify({ message: 'snapshot written', ...target, ...result }));
    } catch (error) {
      failures.push(error);
      deps.log?.(JSON.stringify({ message: 'snapshot failed', ...target, error: String(error) }));
    }
  }
  for (const key of ignored) {
    deps.log?.(JSON.stringify({ message: 'ignored object', key }));
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} snapshot(s) failed`);
  }
  return { written, ignored };
}

let shared: SnapshotLambdaDependencies | undefined;

function dependencies(): SnapshotLambdaDependencies {
  shared ??= {
    pool: createIamPool(
      readIamDatabaseConfig(),
      new URL('./rds_global_bundle.pem', import.meta.url),
    ),
    store: createSnapshotStore(),
    log: (line) => console.log(line),
  };
  return shared;
}

/** Entry point of the `snapshot` Lambda, started by S3 events on `snapshot-requests/`. */
export async function handler(event: S3Event): Promise<SnapshotBatchResult> {
  return processSnapshotRequests(event, dependencies());
}
