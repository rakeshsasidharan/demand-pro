import type { SnapshotStore } from '../snapshot/snapshot_store';
import type { BasePointer, LogEntry, ModelHead } from './log_types';

/**
 * The atomic step of a model change: move the model head forward and write the first entry of
 * every affected scenario under the new model, all or nothing (one DynamoDB
 * `TransactWriteItems`). Fails as a whole when the head moved or any entry's version is taken.
 */
export interface ModelSwitch {
  readonly expectedHead: number;
  readonly nextHead: ModelHead;
  /** `thaw` entries of frozen scenarios and `genesis` entries of new ones. */
  readonly entries: readonly LogEntry[];
}

/** DynamoDB allows 100 items in one transaction; one is the model head. */
export const MAX_SWITCH_ENTRIES = 99;

/**
 * The scenario log and its pointers, with DynamoDB semantics. Every read is strongly
 * consistent: the protocol depends on it, because an eventually consistent tail can be behind
 * and a writer would then race for a version that is already taken.
 */
export interface LogStore {
  /** The newest entry of the scenario, or undefined when it has none. */
  tail(scenarioId: string): Promise<LogEntry | undefined>;
  /** Entries with `from <= version <= to`, ascending. Entries below the base may be gone. */
  range(scenarioId: string, from: number, to: number): Promise<LogEntry[]>;
  get(scenarioId: string, version: number): Promise<LogEntry | undefined>;
  /** Conditional put on the entry's version. False when the version is taken. */
  append(entry: LogEntry): Promise<boolean>;
  basePointer(scenarioId: string): Promise<BasePointer | undefined>;
  /** Moves the base pointer forward only. False when the stored pointer is at or past it. */
  advanceBase(pointer: BasePointer): Promise<boolean>;
  modelHead(): Promise<ModelHead>;
  /** Applies a model switch atomically. False when any condition failed and nothing changed. */
  switchModel(change: ModelSwitch): Promise<boolean>;
  /**
   * Marks entries up to `version` for deletion once a base covers them. DynamoDB deletes them
   * through TTL after the restore window, so a point-in-time restore still finds them.
   */
  expireThrough(scenarioId: string, version: number): Promise<void>;
}

/**
 * The blob side, with S3 semantics. Keys are never overwritten: every blob is immutable.
 *
 * Every write uses a key no other write has used (`deltaBlobKey` and `baseBlobKey` take a fresh
 * write id). Versions alone cannot name a blob: after a point-in-time restore of the table, the
 * same scenario version is written again with different content, while S3 still holds the blob
 * of the discarded timeline.
 */
export interface BlobStore {
  get(key: string): Promise<Uint8Array | undefined>;
  /**
   * Writes only when the key is free. False when it exists already, which for a unique key means
   * an earlier try of this same write landed (an SDK retry after a lost response).
   */
  putIfAbsent(key: string, body: Uint8Array): Promise<boolean>;
}

/**
 * The blob store over the existing snapshot store: S3 with `If-None-Match: *` in AWS, a
 * directory locally. The S3 side of the protocol needs nothing the snapshot code lacks.
 */
export function blobStoreOver(store: SnapshotStore): BlobStore {
  return {
    async get(key: string): Promise<Uint8Array | undefined> {
      const object = await store.get(key);
      return object === undefined ? undefined : new Uint8Array(object.body);
    },
    putIfAbsent(key: string, body: Uint8Array): Promise<boolean> {
      return store.put(key, Buffer.from(body), {
        ifAbsent: true,
        contentType: 'application/octet-stream',
      });
    },
  };
}

function padded(value: number): string {
  return String(value).padStart(12, '0');
}

/**
 * Key of a delta blob. The version keeps keys in log order; `writeId` must be fresh for every
 * write, so a key is never reused (see `BlobStore`).
 */
export function deltaBlobKey(scenarioId: string, version: number, writeId: string): string {
  return `deltas/${scenarioId}/${padded(version)}-${writeId}.bin`;
}

/**
 * Key of a base blob: the whole state of a scenario at a version, under a model epoch. `writeId`
 * must be fresh for every write, as for deltas.
 */
export function baseBlobKey(
  scenarioId: string,
  epoch: number,
  version: number,
  writeId: string,
): string {
  return `bases/${scenarioId}/${padded(epoch)}-${padded(version)}-${writeId}.bin`;
}
