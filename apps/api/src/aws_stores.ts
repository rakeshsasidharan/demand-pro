import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoReasonStore } from './cells/reason_store';
import type { DocumentStores } from './document_app';
import { CompactionRequester } from './event_log/compaction_requests';
import { DynamoAuditStore } from './event_log/dynamo_audit_store';
import { DynamoLogStore } from './event_log/dynamo_log_store';
import { S3BlobStore } from './event_log/s3_blob_store';
import { DynamoImportJobStore } from './import_pipeline/dynamo_job_store';

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/**
 * The stores of the S3 + DynamoDB backend when the function is configured with them
 * (`LOG_TABLE_NAME` and `DATA_BUCKET`); otherwise none, and only the liveness check is served.
 * Compaction requests are dropped as markers in the snapshots bucket when it is configured.
 */
export function storesFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): DocumentStores | undefined {
  const tableName = env['LOG_TABLE_NAME'];
  if (tableName === undefined || tableName === '') {
    return undefined;
  }
  const client = new DynamoDBClient({});
  const markers = env['SNAPSHOTS_BUCKET'];
  return {
    log: new DynamoLogStore({ client, tableName }),
    blobs: new S3BlobStore(requireEnv(env, 'DATA_BUCKET')),
    audit: new DynamoAuditStore(client, tableName),
    reasons: new DynamoReasonStore(client, tableName),
    jobs: new DynamoImportJobStore({ client, tableName }),
    ...(markers === undefined || markers === ''
      ? {}
      : { compaction: new CompactionRequester(new S3BlobStore(markers)) }),
  };
}
