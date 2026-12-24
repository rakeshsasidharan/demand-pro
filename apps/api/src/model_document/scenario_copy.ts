import type { BlobStore, LogStore } from '../event_log/log_store';
import { CorruptLogError } from '../event_log/log_types';
import { ScenarioReplica, type StateMachine } from '../event_log/scenario_replica';
import { sealBody } from '../event_log/stored_format';

/** What a scenario copy carried over: non-null cells and held cells (D23). */
export interface ScenarioCopy {
  readonly copiedValues: number;
  readonly copiedHolds: number;
}

/**
 * Writes the base a copied scenario starts from (design §15.4). It runs in `prepare`, while the
 * source is frozen, so the copy is exactly the source at its frozen version.
 */
export interface ScenarioCopier {
  copy(sourceId: string, frozenVersion: number, blobKey: string): Promise<ScenarioCopy>;
}

/**
 * The copier over the scenario log: builds the source's state at its frozen version with a
 * replica, encodes it as a base and writes it under `blobKey`. `measure` counts what the state
 * holds, for the copy's result and change record.
 */
export function replicaCopier<S>(
  log: LogStore,
  blobs: BlobStore,
  machine: StateMachine<S>,
  measure: (state: S) => ScenarioCopy,
): ScenarioCopier {
  return {
    async copy(sourceId, frozenVersion, blobKey) {
      const replica = new ScenarioReplica(sourceId, log, blobs, machine);
      const { body, copied, version } = await replica.read((view) => ({
        body: sealBody(machine.encode(view.state)),
        copied: measure(view.state),
        version: view.version,
      }));
      if (version !== frozenVersion) {
        throw new CorruptLogError(
          `scenario ${sourceId} moved to version ${String(version)} while frozen at ${String(frozenVersion)}`,
        );
      }
      await blobs.putIfAbsent(blobKey, body);
      return copied;
    },
  };
}
