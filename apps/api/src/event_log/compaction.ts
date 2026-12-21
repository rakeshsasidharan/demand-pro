import { randomUUID } from 'node:crypto';
import { baseBlobKey, type BlobStore, type LogStore } from './log_store';
import type { BasePointer } from './log_types';
import { sealBody } from './stored_format';
import { ScenarioReplica, type ReplicaOptions, type StateMachine } from './scenario_replica';

export interface CompactionResult {
  readonly pointer: BasePointer;
  /** False when the stored pointer was already at or past this base (a concurrent compaction). */
  readonly advanced: boolean;
}

/**
 * Folds a scenario's log into a new base (the snapshot Lambda's job, design §6):
 *
 * 1. Build the state at the current tail from the latest base and the entries after it.
 * 2. Write it to a new, immutable base blob.
 * 3. Move the base pointer forward, never back.
 * 4. Mark the entries the base covers for deletion. Only entries below the base's version are
 *    marked, so the tail entry (which may be a freeze that writers must see) always stays.
 *
 * A crash between steps leaves an unreferenced blob or an unmarked entry: both are harmless and
 * collected later. Concurrent compactions are safe because blobs are never overwritten and the
 * pointer only moves forward.
 */
export async function compactScenario<S>(
  log: LogStore,
  blobs: BlobStore,
  machine: StateMachine<S>,
  scenarioId: string,
  options: ReplicaOptions = {},
): Promise<CompactionResult> {
  const replica = new ScenarioReplica(scenarioId, log, blobs, machine, options);
  const { body, version, epoch } = await replica.read((view) => ({
    body: sealBody(machine.encode(view.state)),
    version: view.version,
    epoch: view.epoch,
  }));
  const pointer: BasePointer = {
    scenarioId,
    version,
    epoch,
    blobKey: baseBlobKey(scenarioId, epoch, version, (options.newId ?? randomUUID)()),
  };
  const current = await log.basePointer(scenarioId);
  if (current !== undefined && current.version >= version) {
    return { pointer: current, advanced: false };
  }
  // A fresh key: after a restore of the table, a base of the discarded timeline may exist for
  // this same version, and must never be mistaken for this one.
  await blobs.putIfAbsent(pointer.blobKey, body);
  const advanced = await log.advanceBase(pointer);
  if (advanced && version > 1) {
    await log.expireThrough(scenarioId, version - 1);
  }
  return { pointer, advanced };
}
