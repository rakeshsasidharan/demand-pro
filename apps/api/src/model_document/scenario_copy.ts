import { compactScenario } from '../event_log/compaction';
import type { BlobStore, LogStore } from '../event_log/log_store';
import { CorruptLogError } from '../event_log/log_types';
import { ScenarioReplica, type StateMachine } from '../event_log/scenario_replica';
import { openBody, sealBody } from '../event_log/stored_format';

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
  /**
   * Folds the source's log into a base before the change freezes it, outside the hold, so that
   * `reuse` finds a base at the frozen version in the common case (§15.4).
   */
  compact?(sourceId: string): Promise<void>;
  /**
   * The source's own base, when it holds exactly the state at `frozenVersion`: the only entries
   * after it are freezes and thaws of the same model. The copy's genesis then names that blob
   * and no data moves. Undefined when the source moved after its compaction.
   */
  reuse?(sourceId: string, frozenVersion: number): Promise<ReusableBase | undefined>;
}

/** An existing base a copy can start from, and what it carries. */
export interface ReusableBase {
  readonly blobKey: string;
  readonly copied: ScenarioCopy;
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
  /**
   * What a base carries, read from its count section and header without decoding its values.
   * Without it a copy never reuses a base.
   */
  measureBase?: (body: Uint8Array) => ScenarioCopy,
): ScenarioCopier {
  return {
    async compact(sourceId) {
      await compactScenario(log, blobs, machine, sourceId);
    },
    async reuse(sourceId, frozenVersion) {
      if (measureBase === undefined) {
        return undefined;
      }
      const pointer = await log.basePointer(sourceId);
      if (pointer === undefined || pointer.version > frozenVersion) {
        return undefined;
      }
      if (pointer.version < frozenVersion) {
        const after = await log.range(sourceId, pointer.version + 1, frozenVersion);
        const unchanged =
          after.length === frozenVersion - pointer.version &&
          after.every(
            (entry) =>
              (entry.kind === 'freeze' || entry.kind === 'thaw') && entry.epoch === pointer.epoch,
          );
        if (!unchanged) {
          return undefined;
        }
      }
      const body = await blobs.get(pointer.blobKey);
      if (body === undefined) {
        return undefined;
      }
      return {
        blobKey: pointer.blobKey,
        copied: measureBase(openBody(`base ${pointer.blobKey}`, body).body),
      };
    },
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
