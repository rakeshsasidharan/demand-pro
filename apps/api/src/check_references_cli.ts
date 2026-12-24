import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { checkReferences } from './event_log/dr_bundle';
import { DynamoLogStore } from './event_log/dynamo_log_store';
import { S3BlobStore } from './event_log/s3_blob_store';

/**
 * The read-only reference check of design §7.4 and `design/dr-runbook.md`: every base pointer,
 * entry and the model head of a table names a blob that exists in a bucket. Run it after a
 * restore, against the restored table and the bucket it will use. It changes nothing.
 *
 *   pnpm --filter @demandpro/api check:references <table> <bucket> [region]
 *
 * Exit code 0 when nothing is missing, 1 when blobs are missing (they are listed), 2 on misuse.
 */
const [tableName, bucket, region] = process.argv.slice(2);
if (tableName === undefined || bucket === undefined) {
  console.error('usage: check:references <table> <bucket> [region]');
  process.exit(2);
}
const config = region === undefined ? {} : { region };
const report = await checkReferences(
  new DynamoLogStore({ client: new DynamoDBClient(config), tableName }),
  new S3BlobStore(bucket, new S3Client(config)),
);
console.log(
  `${String(report.checked)} referenced blobs checked, ${String(report.missing.length)} missing`,
);
for (const key of report.missing) {
  console.log(`MISSING ${key}`);
}
process.exit(report.missing.length === 0 ? 0 : 1);
