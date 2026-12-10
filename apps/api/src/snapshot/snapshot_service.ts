import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { loadScenarioCube, type LoadedCube } from '../cube/load_from_db';
import {
  decodeSnapshot,
  encodeSnapshot,
  isNewer,
  latestPointerKey,
  parseLatestPointer,
  snapshotKey,
  snapshotRequestKey,
  type DecodedSnapshot,
  type LatestPointer,
  type SnapshotTarget,
} from './snapshot_format';
import type { SnapshotStore } from './snapshot_store';

export interface SnapshotWriteResult {
  readonly key: string;
  readonly modelVersion: number;
  readonly scenarioVersion: number;
  /** False when a snapshot of these versions already existed (a concurrent writer won). */
  readonly written: boolean;
  /** Whether `latest.json` now points at this snapshot. */
  readonly pointerUpdated: boolean;
}

const POINTER_ATTEMPTS = 5;

/**
 * Moves `latest.json` forward to `pointer`, never backward. Concurrent writers are safe: the
 * update is conditional on the pointer's tag, so a lost race re-reads and compares again.
 */
async function advancePointer(
  store: SnapshotStore,
  target: SnapshotTarget,
  pointer: LatestPointer,
): Promise<boolean> {
  const key = latestPointerKey(target);
  for (let attempt = 0; attempt < POINTER_ATTEMPTS; attempt += 1) {
    const current = await store.get(key);
    const existing =
      current === undefined ? undefined : parseLatestPointer(current.body.toString('utf8'));
    if (existing !== undefined && !isNewer(pointer, existing)) {
      return false;
    }
    const body = JSON.stringify(pointer);
    const ok =
      current === undefined
        ? await store.put(key, body, { ifAbsent: true, contentType: 'application/json' })
        : await store.put(key, body, { ifMatch: current.etag, contentType: 'application/json' });
    if (ok) {
      return true;
    }
  }
  return false;
}

/** Writes a snapshot of an already loaded cube. Safe to call from any number of writers. */
export async function writeLoadedSnapshot(
  store: SnapshotStore,
  target: SnapshotTarget,
  loaded: LoadedCube,
): Promise<SnapshotWriteResult> {
  const key = snapshotKey(target, loaded.modelVersion, loaded.version);
  const body = await encodeSnapshot({
    cubeId: String(target.cubeId),
    scenarioId: String(target.scenarioId),
    modelVersion: loaded.modelVersion,
    scenarioVersion: loaded.version,
    structure: loaded.structure,
    values: loaded.values,
  });
  // Conditional put: an equal-version snapshot is identical, so the loser just moves on.
  const written = await store.put(key, body, {
    ifAbsent: true,
    contentType: 'application/octet-stream',
  });
  const pointerUpdated = await advancePointer(store, target, {
    key,
    modelVersion: loaded.modelVersion,
    scenarioVersion: loaded.version,
    writtenAt: new Date().toISOString(),
  });
  return {
    key,
    modelVersion: loaded.modelVersion,
    scenarioVersion: loaded.version,
    written,
    pointerUpdated,
  };
}

/**
 * Reads the cube from PostgreSQL and writes a fresh snapshot. Called by the import Lambda and
 * the model service after they commit, and by the snapshot Lambda for a request marker.
 */
export async function writeSnapshot(
  pool: pg.Pool,
  store: SnapshotStore,
  target: SnapshotTarget,
): Promise<SnapshotWriteResult> {
  const loaded = await loadScenarioCube(pool, target);
  return writeLoadedSnapshot(store, target, loaded);
}

/** The latest snapshot of a cube × scenario, or undefined when none exists or it is unreadable. */
export async function readLatestSnapshot(
  store: SnapshotStore,
  target: SnapshotTarget,
): Promise<DecodedSnapshot | undefined> {
  const pointerObject = await store.get(latestPointerKey(target));
  const pointer =
    pointerObject === undefined
      ? undefined
      : parseLatestPointer(pointerObject.body.toString('utf8'));
  if (pointer === undefined) {
    return undefined;
  }
  // The pointer names a key under this target's prefix only.
  if (pointer.key !== snapshotKey(target, pointer.modelVersion, pointer.scenarioVersion)) {
    return undefined;
  }
  const object = await store.get(pointer.key);
  if (object === undefined) {
    return undefined;
  }
  const decoded = await decodeSnapshot(object.body);
  const { header } = decoded;
  if (
    header.cubeId !== String(target.cubeId) ||
    header.scenarioId !== String(target.scenarioId) ||
    header.modelVersion !== pointer.modelVersion ||
    header.scenarioVersion !== pointer.scenarioVersion
  ) {
    return undefined;
  }
  return decoded;
}

/**
 * Drops a marker object in `snapshot-requests/`. The S3 event starts the snapshot Lambda,
 * so the `api` function needs no Lambda-invoke permission and no endpoint for it (§15.2).
 */
export async function requestSnapshot(store: SnapshotStore, target: SnapshotTarget): Promise<void> {
  const requestId = randomUUID();
  await store.put(
    snapshotRequestKey(target, requestId),
    JSON.stringify({ requestedAt: new Date().toISOString() }),
    { contentType: 'application/json' },
  );
}
