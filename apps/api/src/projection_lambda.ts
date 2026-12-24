import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { projectBatch, type ProjectionRecord } from './event_log/audit_projection';
import { DynamoAuditStore } from './event_log/dynamo_audit_store';
import { itemChange, itemEntry } from './event_log/dynamo_log_store';
import type { AuditStore } from './event_log/audit_projection';
import type { BlobStore } from './event_log/log_store';
import { S3BlobStore } from './event_log/s3_blob_store';

export interface ProjectionDependencies {
  readonly store: AuditStore;
  readonly blobs: BlobStore;
  readonly log?: (line: string) => void;
}

type Image = Record<string, AttributeValue>;

/**
 * A stream image as the SDK reads items: Lambda delivers binary attributes as base64 text,
 * where the SDK has bytes.
 */
function toItem(image: NonNullable<DynamoDBRecord['dynamodb']>['NewImage']): Image {
  const item: Image = {};
  for (const [name, value] of Object.entries(image ?? {})) {
    item[name] =
      value.B === undefined
        ? (value as AttributeValue)
        : { B: new Uint8Array(Buffer.from(value.B, 'base64')) };
  }
  return item;
}

/** What the projection reads of one stream record, or nothing for records it ignores. */
export function recordOf(record: DynamoDBRecord): ProjectionRecord | undefined {
  const sequenceNumber = record.dynamodb?.SequenceNumber;
  const image = record.dynamodb?.NewImage;
  if (
    sequenceNumber === undefined ||
    image === undefined ||
    (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY')
  ) {
    return undefined;
  }
  const pk = image['pk']?.S;
  const sk = image['sk']?.S;
  if (pk?.startsWith('SCN#') === true && sk?.startsWith('V#') === true) {
    return { sequenceNumber, entry: itemEntry(toItem(image)) };
  }
  if (pk === 'MODEL' && sk === 'HEAD') {
    const item = toItem(image);
    const change = itemChange(item);
    const version = Number(item['version']?.N);
    if (change === undefined || !Number.isInteger(version)) {
      return undefined;
    }
    const created = record.dynamodb?.ApproximateCreationDateTime;
    return {
      sequenceNumber,
      head: { version, change, at: created === undefined ? 0 : created * 1000 },
    };
  }
  return undefined;
}

/**
 * Projects a batch of table stream records into the audit trail (design §5.6). A record that
 * cannot be projected is reported as a batch item failure, so Lambda retries from it; the
 * others are written again harmlessly, because every item has a key made from the version and
 * the row's index.
 */
export async function projectStreamEvent(
  event: DynamoDBStreamEvent,
  deps: ProjectionDependencies,
): Promise<DynamoDBBatchResponse> {
  const records: ProjectionRecord[] = [];
  const failed: string[] = [];
  for (const record of event.Records) {
    try {
      const projected = recordOf(record);
      if (projected !== undefined) {
        records.push(projected);
      }
    } catch {
      failed.push(record.dynamodb?.SequenceNumber ?? '');
    }
  }
  const result = await projectBatch(records, deps.store, deps.blobs);
  failed.push(...result.failed);
  deps.log?.(
    JSON.stringify({
      event: 'projection.batch',
      records: event.Records.length,
      audit: result.auditWritten,
      modelLog: result.modelLogWritten,
      failed: failed.length,
    }),
  );
  return {
    batchItemFailures: failed.filter((id) => id !== '').map((id) => ({ itemIdentifier: id })),
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set`);
  }
  return value;
}

let dependencies: ProjectionDependencies | undefined;

/** The Lambda entry: the stream event source mapping of the log table starts it. */
export async function handler(event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> {
  dependencies ??= {
    store: new DynamoAuditStore(new DynamoDBClient({}), requireEnv('LOG_TABLE_NAME')),
    blobs: new S3BlobStore(requireEnv('DATA_BUCKET')),
    log: (line) => {
      console.log(line);
    },
  };
  return projectStreamEvent(event, dependencies);
}
