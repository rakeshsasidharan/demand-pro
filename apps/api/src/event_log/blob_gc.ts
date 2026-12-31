import { loadModel } from '../model_document/loaded_model';
import type { BlobStore, LogStore } from './log_store';

/**
 * Blob garbage collection (design §7.2). S3 lifecycle rules count from an object's creation, so
 * they cannot express "N days after it stopped being used". This collector records when each blob
 * stopped being referenced (a `retired-at` tag) and deletes only long after that.
 *
 * Why a restore always finds its blobs: take a restore to T, with T at most 14 days ago, and a blob
 * referenced at T. It can only have been retired after it stopped being referenced, which was after
 * T, so its `retired-at` is after T. Deleting needs `retired-at` older than 16 days, which is before
 * T. Both cannot hold. The argument needs no clock agreement beyond the two days of margin.
 */

/**
 * Prefixes of the blobs the log names (design §2). Change summaries under `audit-changes/` are
 * not among them: the audit trail keeps them as long as its rows, so the collector never lists them.
 */
export const BLOB_PREFIXES = ['bases/', 'deltas/', 'models/'] as const;

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Objects younger than this may be written but not yet named by an entry. */
export const YOUNG_OBJECT_MS = DAY_MS;
/** The 14-day restore window plus 2 days of margin. */
export const RETIRED_FOR_MS = 16 * DAY_MS;

export interface StoredObject {
  readonly key: string;
  /** Epoch milliseconds the object was created. */
  readonly lastModified: number;
}

/** The blob side the collector needs beyond reads: listing, the `retired-at` tag and delete. */
export interface GcBlobStore extends BlobStore {
  /** Every object under the prefix. */
  list(prefix: string): Promise<StoredObject[]>;
  /** The `retired-at` tag, as epoch milliseconds. Undefined when the object has none. */
  retiredAt(key: string): Promise<number | undefined>;
  retire(key: string, at: number): Promise<void>;
  unretire(key: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** The references could not be established. Nothing is retired or deleted. */
export class UnsafeToCollectError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'UnsafeToCollectError';
  }
}

/** Every blob key that something in the table points at. */
export async function referencedBlobs(log: LogStore, blobs: BlobStore): Promise<Set<string>> {
  const head = await log.modelHead();
  if (head.modelKey === undefined) {
    throw new UnsafeToCollectError('the model head names no model document');
  }
  const referenced = new Set<string>([head.modelKey]);
  // Scenarios come from the model document, never from a scan of the table.
  const model = await loadModel(blobs, head.modelKey);
  for (const scenario of model.document.scenarios) {
    const pointer = await log.basePointer(scenario.id);
    if (pointer !== undefined) {
      referenced.add(pointer.blobKey);
    }
    const tail = await log.tail(scenario.id);
    if (tail === undefined) {
      continue;
    }
    // Entries a base covers may be expired but not yet deleted: they still count.
    const entries = await log.range(scenario.id, 1, tail.version);
    for (const entry of entries) {
      if (entry.blobKey !== undefined) {
        referenced.add(entry.blobKey);
      }
      if (entry.modelKey !== undefined) {
        referenced.add(entry.modelKey);
      }
    }
  }
  return referenced;
}

export interface CollectionResult {
  /** Referenced blobs seen. */
  readonly referenced: number;
  readonly retired: readonly string[];
  readonly unretired: readonly string[];
  readonly deleted: readonly string[];
  /** Unreferenced objects left alone because they are younger than a day. */
  readonly young: number;
}

export interface CollectionOptions {
  readonly now?: () => number;
  readonly youngMs?: number;
  readonly retiredForMs?: number;
}

/**
 * One run. The references are read before the objects are listed, so a blob written during the
 * run is either young or referenced. A failure while reading the references throws before any
 * change; a failure on one object is raised after the others were handled.
 */
export async function collectGarbage(
  log: LogStore,
  blobs: GcBlobStore,
  options: CollectionOptions = {},
): Promise<CollectionResult> {
  const now = (options.now ?? Date.now)();
  const youngMs = options.youngMs ?? YOUNG_OBJECT_MS;
  const retiredForMs = options.retiredForMs ?? RETIRED_FOR_MS;
  const referenced = await referencedBlobs(log, blobs);

  const retired: string[] = [];
  const unretired: string[] = [];
  const deleted: string[] = [];
  const failures: unknown[] = [];
  let young = 0;
  let seenReferenced = 0;
  for (const prefix of BLOB_PREFIXES) {
    for (const object of await blobs.list(prefix)) {
      try {
        const tag = await blobs.retiredAt(object.key);
        if (referenced.has(object.key)) {
          seenReferenced += 1;
          if (tag !== undefined) {
            await blobs.unretire(object.key);
            unretired.push(object.key);
          }
          continue;
        }
        if (now - object.lastModified < youngMs) {
          young += 1;
          continue;
        }
        if (tag === undefined) {
          await blobs.retire(object.key, now);
          retired.push(object.key);
        } else if (now - tag > retiredForMs && !referenced.has(object.key)) {
          await blobs.delete(object.key);
          deleted.push(object.key);
        }
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} object(s) could not be collected`);
  }
  return { referenced: seenReferenced, retired, unretired, deleted, young };
}
