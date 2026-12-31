import { gunzipSync } from 'node:zlib';
import { referencedBlobs } from './blob_gc';
import type { BlobStore, LogStore } from './log_store';
import { loadModel, ModelDocumentMissingError } from '../model_document/loaded_model';

/**
 * The daily DR bundle of design §7.4: the table and the blobs it references, copied together into
 * the DR bucket in us-east-1 so that one restore finds both. The steps are plain functions over
 * small interfaces, so the workflow (Step Functions) only sequences them and every rule is tested
 * on the memory stores.
 *
 * Layout of the DR bucket:
 *   exports/<T>/...            the table export of time T (DynamoDB writes it)
 *   <blob key>                 every referenced blob, under its own key (bases/, deltas/, models/)
 *   bundles/<T>/manifest.json  written last: a bundle without one is incomplete and never restored
 */

/** The DR bucket: the blobs and the exports, with the operations the workflow needs. */
export interface DrBucket extends BlobStore {
  exists(key: string): Promise<boolean>;
  /** Copies the object from the data bucket, which holds the same key. False when it is missing. */
  copyFrom(source: BlobStore, key: string): Promise<boolean>;
  put(key: string, body: Uint8Array): Promise<void>;
  list(prefix: string): Promise<string[]>;
  delete(keys: readonly string[]): Promise<void>;
}

export const MANIFEST_FORMAT = 1;
/** Bundles kept in the DR bucket. */
export const KEPT_BUNDLES = 7;

export interface BundleManifest {
  readonly format: typeof MANIFEST_FORMAT;
  /** Epoch milliseconds the export reads the table at. */
  readonly at: number;
  readonly exportArn: string;
  /** Where the export lies in the DR bucket, with a trailing slash. */
  readonly exportPrefix: string;
  /** What the table looked like: the model version and each scenario's tail version. */
  readonly fingerprint: Fingerprint;
  /** Every referenced blob key. All of them are in the DR bucket when this manifest exists. */
  readonly keys: readonly string[];
}

export interface Fingerprint {
  readonly modelVersion: number;
  readonly tails: Readonly<Record<string, number>>;
}

export const bundlePrefix = (at: number): string => `bundles/${String(at).padStart(15, '0')}/`;
export const exportPrefixOf = (at: number): string => `exports/${String(at).padStart(15, '0')}/`;
export const manifestKey = (at: number): string => `${bundlePrefix(at)}manifest.json`;

/** The model version and scenario tails: moves whenever anything was committed. */
export async function fingerprintOf(log: LogStore, blobs: BlobStore): Promise<Fingerprint> {
  const head = await log.modelHead();
  if (head.modelKey === undefined) {
    throw new Error('the model head names no model document');
  }
  const model = await loadModel(blobs, head.modelKey);
  const tails: Record<string, number> = {};
  for (const scenario of model.document.scenarios) {
    tails[scenario.id] = (await log.tail(scenario.id))?.version ?? 0;
  }
  return { modelVersion: head.version, tails };
}

function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  const keys = new Set([...Object.keys(a.tails), ...Object.keys(b.tails)]);
  return (
    a.modelVersion === b.modelVersion && [...keys].every((key) => a.tails[key] === b.tails[key])
  );
}

/** The complete manifests, oldest first. A bundle without a manifest does not count. */
export async function listManifests(dr: DrBucket): Promise<BundleManifest[]> {
  const keys = (await dr.list('bundles/')).filter((key) => key.endsWith('/manifest.json')).sort();
  const manifests: BundleManifest[] = [];
  for (const key of keys) {
    const body = await dr.get(key);
    if (body !== undefined) {
      manifests.push(JSON.parse(Buffer.from(body).toString('utf8')) as BundleManifest);
    }
  }
  return manifests;
}

/** Step 1: whether anything moved since the newest bundle. False means the day is idle. */
export async function somethingMoved(
  log: LogStore,
  source: BlobStore,
  dr: DrBucket,
): Promise<boolean> {
  const manifests = await listManifests(dr);
  const newest = manifests[manifests.length - 1];
  return (
    newest === undefined || !sameFingerprint(newest.fingerprint, await fingerprintOf(log, source))
  );
}

/**
 * Step 4's input: every blob the exported table names, read from the export itself rather than
 * from the live table, so the list matches the moment T exactly. Entries (`SCN#…`) name `blobKey`
 * and `modelKey`; base pointers (sk `BASE`) name `blobKey`; the head names `modelKey`; audit
 * rows (`AUDIT#…`) with a large change summary name `changesKey` (`audit-changes/`).
 */
export async function referencedKeysFromExport(
  dr: DrBucket,
  exportPrefix: string,
): Promise<string[]> {
  const keys = new Set<string>();
  const files = (await dr.list(`${exportPrefix}AWSDynamoDB/`)).filter(
    (key) => key.includes('/data/') && key.endsWith('.json.gz'),
  );
  for (const file of files) {
    const body = await dr.get(file);
    if (body === undefined) {
      throw new Error(`export file ${file} is missing`);
    }
    for (const line of gunzipSync(body).toString('utf8').split('\n')) {
      if (line.trim() === '') {
        continue;
      }
      const item = (JSON.parse(line) as { Item?: Record<string, { S?: string }> }).Item;
      for (const name of ['blobKey', 'modelKey', 'changesKey'] as const) {
        const value = item?.[name]?.S;
        if (value !== undefined) {
          keys.add(value);
        }
      }
    }
  }
  return [...keys].sort();
}

export interface CopyResult {
  readonly copied: number;
  readonly alreadyThere: number;
}

/**
 * Step 4: copies each referenced blob that is not in the DR bucket yet. Keys are immutable and
 * unique, so "already there" means "already copied". A blob the data bucket no longer has is an
 * error: the bundle would not restore.
 */
export async function copyReferenced(
  keys: readonly string[],
  source: BlobStore,
  dr: DrBucket,
): Promise<CopyResult> {
  let copied = 0;
  let alreadyThere = 0;
  const missing: string[] = [];
  for (const key of keys) {
    if (await dr.exists(key)) {
      alreadyThere += 1;
    } else if (await dr.copyFrom(source, key)) {
      copied += 1;
    } else {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `${missing.length} referenced blob(s) are missing: ${missing.slice(0, 5).join(', ')}`,
    );
  }
  return { copied, alreadyThere };
}

/** Step 5: the manifest, last. Every key in it is in the DR bucket, which this checks first. */
export async function writeManifest(manifest: BundleManifest, dr: DrBucket): Promise<void> {
  for (const key of manifest.keys) {
    if (!(await dr.exists(key))) {
      throw new Error(`blob ${key} is not in the DR bucket; the manifest is not written`);
    }
  }
  await dr.put(manifestKey(manifest.at), Buffer.from(JSON.stringify(manifest)));
}

export interface PruneResult {
  readonly keptBundles: number;
  readonly deleted: number;
}

/**
 * Step 6: keeps the last 7 manifests, their exports and the union of their keys, and deletes the
 * rest: older manifests, exports with no kept manifest (including those of failed runs) and blobs
 * no kept manifest names.
 */
export async function pruneBundles(dr: DrBucket, keep = KEPT_BUNDLES): Promise<PruneResult> {
  const manifests = await listManifests(dr);
  const kept = manifests.slice(-keep);
  const keptKeys = new Set(kept.flatMap((manifest) => manifest.keys));
  const keptPrefixes = kept.map((manifest) => manifest.exportPrefix);
  const keptManifestKeys = new Set(kept.map((manifest) => manifestKey(manifest.at)));
  const doomed: string[] = [];
  for (const key of await dr.list('')) {
    if (key.startsWith('bundles/')) {
      if (!keptManifestKeys.has(key)) {
        doomed.push(key);
      }
    } else if (key.startsWith('exports/')) {
      if (!keptPrefixes.some((prefix) => key.startsWith(prefix))) {
        doomed.push(key);
      }
    } else if (!keptKeys.has(key)) {
      doomed.push(key);
    }
  }
  await dr.delete(doomed);
  return { keptBundles: kept.length, deleted: doomed.length };
}

export interface ReferenceCheck {
  readonly checked: number;
  /** Referenced keys the blob store does not have. Empty when the table and the blobs agree. */
  readonly missing: readonly string[];
}

/**
 * The read-only reference check (design §7.4): every base pointer, every entry and the model head
 * names a blob that exists. Run it after a restore, against the restored table and the bucket it
 * will use. It changes nothing.
 */
export async function checkReferences(
  log: LogStore,
  blobs: BlobStore & { exists?: (key: string) => Promise<boolean> },
): Promise<ReferenceCheck> {
  let referenced: Set<string>;
  try {
    referenced = await referencedBlobs(log, blobs);
  } catch (error) {
    // Without the model document the scenarios cannot be listed: report it, the first thing to fix.
    if (error instanceof ModelDocumentMissingError) {
      return { checked: 1, missing: [error.key] };
    }
    throw error;
  }
  const missing: string[] = [];
  for (const key of [...referenced].sort()) {
    const exists =
      blobs.exists === undefined ? (await blobs.get(key)) !== undefined : await blobs.exists(key);
    if (!exists) {
      missing.push(key);
    }
  }
  return { checked: referenced.size, missing };
}
