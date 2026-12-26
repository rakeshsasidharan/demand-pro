import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import {
  copyReferenced,
  exportPrefixOf,
  fingerprintOf,
  pruneBundles,
  referencedKeysFromExport,
  somethingMoved,
  writeManifest,
  MANIFEST_FORMAT,
  type DrBucket,
  type Fingerprint,
} from './event_log/dr_bundle';
import { DynamoLogStore } from './event_log/dynamo_log_store';
import type { BlobStore, LogStore } from './event_log/log_store';
import { S3BlobStore } from './event_log/s3_blob_store';
import { S3DrBucket } from './event_log/s3_dr_bucket';

/** What the state machine passes between its steps. */
export type DrBundleEvent =
  | { readonly step: 'check' }
  | {
      readonly step: 'finish';
      readonly at: number;
      readonly exportArn: string;
      readonly fingerprint: Fingerprint;
    };

export type DrBundleOutput =
  | { readonly moved: false }
  | {
      readonly moved: true;
      readonly at: number;
      /** Seconds, for `ExportTableToPointInTime`. */
      readonly exportTimeSeconds: number;
      readonly exportPrefix: string;
      readonly fingerprint: Fingerprint;
    }
  | {
      readonly done: true;
      readonly keys: number;
      readonly copied: number;
      readonly deleted: number;
    };

export interface DrBundleDependencies {
  readonly log: LogStore;
  readonly source: BlobStore;
  readonly dr: DrBucket;
  readonly now?: () => number;
}

/** Two minutes behind the clock: the export reads PITR data, which trails slightly. */
const EXPORT_LAG_MS = 2 * 60 * 1000;

/**
 * The Lambda steps of the daily bundle (design §7.4). The state machine sequences them around the
 * export: `check` (skip when idle, choose T), then the table export, then `finish` (copy the
 * referenced blobs, write the manifest last, prune). Every step is safe to repeat.
 */
export async function runDrBundleStep(
  event: DrBundleEvent,
  deps: DrBundleDependencies,
): Promise<DrBundleOutput> {
  if (event.step === 'check') {
    if (!(await somethingMoved(deps.log, deps.source, deps.dr))) {
      return { moved: false };
    }
    const at = (deps.now ?? Date.now)() - EXPORT_LAG_MS;
    return {
      moved: true,
      at,
      exportTimeSeconds: Math.floor(at / 1000),
      exportPrefix: exportPrefixOf(at),
      fingerprint: await fingerprintOf(deps.log, deps.source),
    };
  }
  const exportPrefix = exportPrefixOf(event.at);
  const keys = await referencedKeysFromExport(deps.dr, exportPrefix);
  const copy = await copyReferenced(keys, deps.source, deps.dr);
  await writeManifest(
    {
      format: MANIFEST_FORMAT,
      at: event.at,
      exportArn: event.exportArn,
      exportPrefix,
      fingerprint: event.fingerprint,
      keys,
    },
    deps.dr,
  );
  const pruned = await pruneBundles(deps.dr);
  return { done: true, keys: keys.length, copied: copy.copied, deleted: pruned.deleted };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/** Entry point of the `dr-bundle` Lambda, called by the daily state machine. */
export async function handler(event: DrBundleEvent): Promise<DrBundleOutput> {
  const dataBucket = requireEnv('DATA_BUCKET');
  const result = await runDrBundleStep(event, {
    log: new DynamoLogStore({
      client: new DynamoDBClient({}),
      tableName: requireEnv('LOG_TABLE_NAME'),
    }),
    source: new S3BlobStore(dataBucket),
    dr: new S3DrBucket(
      requireEnv('DR_BUCKET'),
      dataBucket,
      new S3Client({ region: requireEnv('DR_REGION') }),
    ),
  });
  console.log(JSON.stringify({ message: 'dr bundle step', step: event.step, ...result }));
  return result;
}
