import type { S3Event } from 'aws-lambda';
import { compactScenario } from './event_log/compaction';
import type { BlobStore, LogStore } from './event_log/log_store';
import type { StateMachine } from './event_log/scenario_replica';
import { ScenarioCubesMachine } from './cube';
import { storesFromEnvironment } from './aws_stores';
import { parseSnapshotRequestKey } from './snapshot/snapshot_format';

/** S3 URL-encodes object keys in events: spaces become `+`, other bytes `%XX`. */
function decodeKey(raw: string): string {
  return decodeURIComponent(raw.replace(/\+/g, ' '));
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
