import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { collectGarbage, type CollectionResult } from './event_log/blob_gc';
import { DynamoLogStore } from './event_log/dynamo_log_store';
import { S3GcBlobStore } from './event_log/s3_gc_store';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/** Entry point of the `gc` Lambda, started daily by a schedule (design §7.2). */
export async function handler(): Promise<
  Pick<CollectionResult, 'referenced' | 'young'> & {
    retired: number;
    unretired: number;
    deleted: number;
  }
> {
  const result = await collectGarbage(
    new DynamoLogStore({
      client: new DynamoDBClient({}),
      tableName: requireEnv('LOG_TABLE_NAME'),
    }),
    new S3GcBlobStore(requireEnv('DATA_BUCKET')),
  );
  const summary = {
    referenced: result.referenced,
    young: result.young,
    retired: result.retired.length,
    unretired: result.unretired.length,
    deleted: result.deleted.length,
  };
  console.log(JSON.stringify({ message: 'blob garbage collection', ...summary }));
  return summary;
}
