import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';

/**
 * Least-privilege access to the log table and the data bucket, per function
 * (design/storage-consistency-protocol.md §18.3, S3 prefixes as in §2).
 *
 * - Every DynamoDB statement names the exact table (and, for the stream, its stream ARNs) and
 *   carries a `dynamodb:LeadingKeys` condition, so a function reaches only its own partitions.
 * - No statement grants `dynamodb:Scan` or `dynamodb:*`: a scan ignores the leading-key
 *   condition (checked in AWS, §18.3).
 * - `TransactWriteItems` is authorised by its parts, `PutItem`, `UpdateItem` and
 *   `ConditionCheckItem`, so those are the write actions.
 * - No app function gets `s3:DeleteObject` (§7.2). Only the garbage collector does, and only on
 *   the three blob prefixes.
 */
export type LogRole =
  'api' | 'import' | 'snapshot' | 'projectionConsumer' | 'garbageCollector' | 'drBundle';

export interface LogResources {
  /** ARN of `demandpro-<env>-log` (or the restored table that replaces it). */
  readonly tableArn: string;
  /** ARN of the table's stream, with the stream label (or a `*` label for a restored table). */
  readonly streamArn: string;
  /** ARN of the environment's data bucket. */
  readonly bucketArn: string;
}

/** Partition keys (leading keys) of the log table, by what they hold (§2). */
const SCENARIOS = 'SCN#*';
const MODEL = 'MODEL';
const CONFIG = 'CONFIG';
const JOBS = 'JOB#*';
const AUDIT = 'AUDIT#*';
const MODEL_LOG = 'MODELLOG';

const READ_ACTIONS = ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query'];
const WRITE_ACTIONS = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem'];

/** The blob prefixes of the data bucket. */
export const BLOB_PREFIXES = ['bases/', 'deltas/', 'models/'] as const;

interface Partitions {
  readonly read?: readonly string[];
  readonly write?: readonly string[];
  /** Blob prefixes the role may read. */
  readonly getBlobs?: readonly string[];
  /** Blob prefixes the role may create. */
  readonly putBlobs?: readonly string[];
}

const PARTITIONS: Record<Exclude<LogRole, 'garbageCollector' | 'drBundle'>, Partitions> = {
  api: {
    read: [SCENARIOS, MODEL, CONFIG, JOBS, AUDIT, MODEL_LOG],
    write: [SCENARIOS, MODEL, CONFIG, JOBS],
    getBlobs: ['bases/', 'deltas/', 'models/'],
    putBlobs: ['deltas/', 'models/'],
  },
  import: {
    read: [SCENARIOS, MODEL, JOBS],
    write: [SCENARIOS, MODEL, JOBS],
    getBlobs: ['bases/', 'deltas/', 'models/'],
    putBlobs: ['bases/', 'deltas/', 'models/'],
  },
  snapshot: {
    read: [SCENARIOS, MODEL],
    // The base pointer and `ttl` of entries a base covers.
    write: [SCENARIOS],
    getBlobs: ['bases/', 'deltas/', 'models/'],
    putBlobs: ['bases/'],
  },
  // Reads the stream, not the table. It is the only writer of the audit trail, so the API
  // cannot forge or erase it.
  projectionConsumer: {
    write: [AUDIT, MODEL_LOG],
    getBlobs: ['deltas/'],
  },
};

function leadingKeys(keys: readonly string[]): Record<string, unknown> {
  return { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...keys] } };
}

/** `s3:ListBucket` limited to prefixes: without it S3 answers 403, not 404, for a missing key. */
function listPrefixes(role: LogRole, bucketArn: string, prefixes: readonly string[]) {
  return new PolicyStatement({
    sid: `${role}ListBlobs`,
    effect: Effect.ALLOW,
    actions: ['s3:ListBucket'],
    resources: [bucketArn],
    conditions: { StringLike: { 's3:prefix': prefixes.map((prefix) => `${prefix}*`) } },
  });
}

function objects(bucketArn: string, prefixes: readonly string[]): string[] {
  return prefixes.map((prefix) => `${bucketArn}/${prefix}*`);
}

/**
 * The statements of one role. Sids are `<role>…` so tests and reviewers can tell the roles
 * apart; the api, import and snapshot roles keep the S3 and database statements they already
 * have for the imports and snapshots buckets.
 */
export function logAccessStatements(role: LogRole, resources: LogResources): PolicyStatement[] {
  const { tableArn, streamArn, bucketArn } = resources;
  if (role === 'garbageCollector') {
    return [
      new PolicyStatement({
        sid: 'garbageCollectorReadLog',
        actions: READ_ACTIONS,
        resources: [tableArn],
        conditions: leadingKeys([SCENARIOS, MODEL]),
      }),
      listPrefixes(role, bucketArn, BLOB_PREFIXES),
      new PolicyStatement({
        sid: 'garbageCollectorBlobs',
        actions: ['s3:GetObject', 's3:GetObjectTagging', 's3:PutObjectTagging', 's3:DeleteObject'],
        resources: objects(bucketArn, BLOB_PREFIXES),
      }),
    ];
  }
  if (role === 'drBundle') {
    // Exports the table to the DR bucket and copies the blob prefixes. It reads only the scenario
    // tails and the model head, to tell an idle day from one with changes (§7.4 step 1), and
    // never changes an item. The export statement on the DR bucket belongs to the job that owns
    // that bucket.
    return [
      new PolicyStatement({
        sid: 'drBundleReadLog',
        actions: READ_ACTIONS,
        resources: [tableArn],
        conditions: leadingKeys([SCENARIOS, MODEL]),
      }),
      new PolicyStatement({
        sid: 'drBundleExportTable',
        actions: ['dynamodb:ExportTableToPointInTime', 'dynamodb:DescribeExport'],
        resources: [tableArn, `${tableArn}/export/*`],
      }),
      listPrefixes(role, bucketArn, BLOB_PREFIXES),
      new PolicyStatement({
        sid: 'drBundleReadBlobs',
        actions: ['s3:GetObject'],
        resources: objects(bucketArn, BLOB_PREFIXES),
      }),
    ];
  }

  const partitions = PARTITIONS[role];
  const statements: PolicyStatement[] = [];
  if (role === 'projectionConsumer') {
    statements.push(
      new PolicyStatement({
        sid: 'projectionConsumerReadStream',
        actions: ['dynamodb:DescribeStream', 'dynamodb:GetRecords', 'dynamodb:GetShardIterator'],
        resources: [streamArn],
      }),
    );
  }
  if (partitions.read !== undefined) {
    statements.push(
      new PolicyStatement({
        sid: `${role}ReadLog`,
        actions: READ_ACTIONS,
        resources: [tableArn],
        conditions: leadingKeys(partitions.read),
      }),
    );
  }
  if (partitions.write !== undefined) {
    statements.push(
      new PolicyStatement({
        sid: `${role}WriteLog`,
        actions: WRITE_ACTIONS,
        resources: [tableArn],
        conditions: leadingKeys(partitions.write),
      }),
    );
  }
  if (partitions.getBlobs !== undefined) {
    statements.push(
      listPrefixes(role, bucketArn, partitions.getBlobs),
      new PolicyStatement({
        sid: `${role}ReadBlobs`,
        actions: ['s3:GetObject'],
        resources: objects(bucketArn, partitions.getBlobs),
      }),
    );
  }
  if (partitions.putBlobs !== undefined) {
    statements.push(
      new PolicyStatement({
        sid: `${role}WriteBlobs`,
        actions: ['s3:PutObject'],
        resources: objects(bucketArn, partitions.putBlobs),
      }),
    );
  }
  return statements;
}
