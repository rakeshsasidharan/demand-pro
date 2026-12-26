import type { S3Event } from 'aws-lambda';
import type pg from 'pg';
import { compactScenario } from './event_log/compaction';
import type { BlobStore, LogStore } from './event_log/log_store';
import type { StateMachine } from './event_log/scenario_replica';
import { ScenarioCubesMachine } from './cube';
import { storesFromEnvironment } from './aws_stores';
import { parseSnapshotRequestKey, type SnapshotTarget } from './snapshot/snapshot_format';
import { writeSnapshot, type SnapshotWriteResult } from './snapshot/snapshot_service';
import type { SnapshotStore } from './snapshot/snapshot_store';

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

export interface SnapshotCompactionDependencies<S> {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  readonly machine: StateMachine<S>;
  readonly logLine?: (line: string) => void;
}

/**
 * Handles the legacy `snapshot-requests/` markers on the new backend (design §5.4): cube
 * snapshots no longer exist, a scenario's base is what a replica loads, so a marker that names
 * a scenario compacts it. Markers for the same scenario collapse into one compaction, a marker
 * that names none is ignored, and a failed compaction throws after the others ran, so Lambda's
 * retry runs the batch again (a scenario already compacted at its tail is left alone).
 */
export async function compactSnapshotRequests<S>(
  event: S3Event,
  deps: SnapshotCompactionDependencies<S>,
): Promise<{ readonly compacted: readonly string[]; readonly ignored: readonly string[] }> {
  const scenarios = new Set<string>();
  const ignored: string[] = [];
  for (const record of event.Records) {
    const key = decodeKey(record.s3.object.key);
    const target = parseSnapshotRequestKey(key);
    if (target === undefined) {
      ignored.push(key);
    } else {
      scenarios.add(String(target.scenarioId));
    }
  }
  const compacted: string[] = [];
  const failures: unknown[] = [];
  for (const scenarioId of scenarios) {
    try {
      const result = await compactScenario(deps.log, deps.blobs, deps.machine, scenarioId);
      compacted.push(scenarioId);
      deps.logLine?.(
        JSON.stringify({
          message: 'scenario compacted',
          scenarioId,
          advanced: result.advanced,
          version: result.pointer.version,
        }),
      );
    } catch (error) {
      failures.push(error);
      deps.logLine?.(
        JSON.stringify({ message: 'compaction failed', scenarioId, error: String(error) }),
      );
    }
  }
  for (const key of ignored) {
    deps.logLine?.(JSON.stringify({ message: 'ignored object', key }));
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} compaction(s) failed`);
  }
  return { compacted, ignored };
}

let shared: SnapshotCompactionDependencies<unknown> | undefined;

function dependencies(): SnapshotCompactionDependencies<unknown> {
  if (shared === undefined) {
    const stores = storesFromEnvironment();
    if (stores === undefined) {
      throw new Error('LOG_TABLE_NAME is not set');
    }
    shared = {
      log: stores.log,
      blobs: stores.blobs,
      machine: new ScenarioCubesMachine() as StateMachine<unknown>,
      logLine: (line) => console.log(line),
    };
  }
  return shared;
}

/** Entry point of the `snapshot` Lambda, started by S3 events on `snapshot-requests/`. */
export async function handler(event: S3Event) {
  return compactSnapshotRequests(event, dependencies());
}
