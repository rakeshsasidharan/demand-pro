import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { join } from 'node:path';
import { DynamoReasonStore, MemoryReasonStore } from './cells/reason_store';
import type { DocumentStores } from './document_app';
import { DynamoAuditStore } from './event_log/dynamo_audit_store';
import { DynamoLogStore, createLogTable } from './event_log/dynamo_log_store';
import { LocalDiskBlobStore } from './event_log/local_disk_blob_store';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from './event_log/memory_stores';
import { DynamoImportJobStore } from './import_pipeline/dynamo_job_store';
import { MemoryImportJobStore } from './import_pipeline/memory_job_store';

/** The log table the local server uses on DynamoDB Local when none is named. */
export const DEFAULT_LOCAL_TABLE = 'demandpro-local-log';

/** A table name DynamoDB accepts: 3 to 255 of letters, digits, `_`, `-` and `.`. */
const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;

/**
 * Where the local server keeps its data (tech spec §13): in memory, gone when it stops, or on
 * DynamoDB Local (`pnpm db:up`) with the blobs in a directory, as the end-to-end acceptance
 * suite runs it. The second is chosen by `DEMANDPRO_DYNAMODB_URL`.
 */
export type LocalStoresConfig =
  | { readonly kind: 'memory' }
  | {
      readonly kind: 'dynamodb';
      readonly endpoint: string;
      readonly tableName: string;
      readonly blobDirectory: string;
    };

/**
 * Reads the local store settings:
 * - `DEMANDPRO_DYNAMODB_URL`: DynamoDB Local, for example `http://127.0.0.1:8001`;
 * - `DEMANDPRO_LOG_TABLE`: its log table, created when missing (default `demandpro-local-log`);
 * - `DEMANDPRO_BLOB_DIR`: the blob directory (default `.local/blobs` under `cwd`).
 */
export function localStoresConfig(env: NodeJS.ProcessEnv, cwd: string): LocalStoresConfig {
  const endpoint = env['DEMANDPRO_DYNAMODB_URL'];
  if (endpoint === undefined || endpoint === '') {
    return { kind: 'memory' };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`DEMANDPRO_DYNAMODB_URL "${endpoint}" is not a URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`DEMANDPRO_DYNAMODB_URL "${endpoint}" must be an http or https URL`);
  }
  const tableName = env['DEMANDPRO_LOG_TABLE'] ?? DEFAULT_LOCAL_TABLE;
  if (!TABLE_NAME.test(tableName)) {
    throw new Error(`DEMANDPRO_LOG_TABLE "${tableName}" is not a valid DynamoDB table name`);
  }
  const blobs = env['DEMANDPRO_BLOB_DIR'];
  return {
    kind: 'dynamodb',
    endpoint: url.origin,
    tableName,
    blobDirectory: blobs === undefined || blobs === '' ? join(cwd, '.local', 'blobs') : blobs,
  };
}

export interface OpenedStores {
  readonly stores: DocumentStores;
  /** Releases the DynamoDB client, if any. */
  close(): void;
}

/**
 * Opens the stores of a configuration. On DynamoDB Local the log table is created first when it
 * does not exist, so a fresh table name starts an empty environment. The model head starts at
 * version 0 in both cases, so the seed (or the first admin change) writes model version 1.
 */
export async function openLocalStores(config: LocalStoresConfig): Promise<OpenedStores> {
  if (config.kind === 'memory') {
    return {
      stores: {
        log: new MemoryLogStore({ initialModelVersion: 0 }),
        blobs: new MemoryBlobStore(),
        audit: new MemoryAuditStore(),
        reasons: new MemoryReasonStore(),
        jobs: new MemoryImportJobStore(),
      },
      close: () => undefined,
    };
  }
  const client = new DynamoDBClient({
    endpoint: config.endpoint,
    region: 'us-west-2',
    // DynamoDB Local accepts any credentials; fixed ones keep the SDK from looking for real ones.
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  await createLogTable(client, config.tableName);
  const { tableName } = config;
  return {
    stores: {
      log: new DynamoLogStore({ client, tableName, initialModelVersion: 0 }),
      blobs: new LocalDiskBlobStore(config.blobDirectory),
      audit: new DynamoAuditStore(client, tableName),
      reasons: new DynamoReasonStore(client, tableName),
      jobs: new DynamoImportJobStore({ client, tableName }),
    },
    close: () => {
      client.destroy();
    },
  };
}
