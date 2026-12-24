import {
  ConditionalCheckFailedException,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  type AttributeValue,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import type { ImportReport, ImportType } from '../import';
import type { ImportJobParams, ImportJobStatus } from '../import_jobs/import_job_repository';
import { CorruptLogError } from '../event_log/log_types';
import type {
  ImportJobRecord,
  ImportJobStore,
  Lease,
  NewImportJob,
  ScenarioProgress,
} from './job_store';

type Item = Record<string, AttributeValue>;

const JOB_SORT_KEY = 'JOB';

function jobKey(id: string): Item {
  return { pk: { S: `JOB#${id}` }, sk: { S: JOB_SORT_KEY } };
}

function text(item: Item, name: string): string | undefined {
  return item[name]?.S;
}

function number(item: Item, name: string): number | undefined {
  const value = item[name]?.N;
  return value === undefined ? undefined : Number(value);
}

function required<T>(value: T | undefined, item: Item, name: string): T {
  if (value === undefined) {
    throw new CorruptLogError(`item ${text(item, 'pk')}/${text(item, 'sk')} has no ${name}`);
  }
  return value;
}

/** The job as the repositories of today answer it, plus lease and progress. */
export function itemJob(item: Item): ImportJobRecord {
  const report = text(item, 'report');
  const startedAt = number(item, 'startedAt');
  const finishedAt = number(item, 'finishedAt');
  const progress = Object.values(item['progress']?.M ?? {})
    .map((entry) => JSON.parse(required(entry.S, item, 'progress entry')) as ScenarioProgress)
    .sort((a, b) => (a.scenario < b.scenario ? -1 : 1));
  return {
    id: required(text(item, 'id'), item, 'id'),
    type: required(text(item, 'type'), item, 'type') as ImportType,
    s3Key: text(item, 's3Key') ?? null,
    params: JSON.parse(text(item, 'params') ?? '{}') as ImportJobParams,
    status: required(text(item, 'status'), item, 'status') as ImportJobStatus,
    report: report === undefined ? null : (JSON.parse(report) as ImportReport),
    createdBy: text(item, 'createdBy') ?? null,
    createdAt: new Date(required(number(item, 'createdAt'), item, 'createdAt')),
    startedAt: startedAt === undefined ? null : new Date(startedAt),
    finishedAt: finishedAt === undefined ? null : new Date(finishedAt),
    leaseOwner: text(item, 'leaseOwner') ?? null,
    leaseUntil: number(item, 'leaseUntil') ?? null,
    attempts: number(item, 'attempts') ?? 0,
    progress,
  };
}

export interface DynamoImportJobStoreOptions {
  readonly client: DynamoDBClient;
  /** The log table: jobs live next to the scenario logs under their own key prefix. */
  readonly tableName: string;
  readonly now?: () => number;
}

/**
 * Import jobs as `JOB#<id>` items of the log table (design §2). The claim is one `UpdateItem`
 * whose condition is the whole protocol: a job is taken while `pending`, or `running` with an
 * expired lease. Renewing, recording progress and finishing carry the lease owner in their
 * condition, so a runner that outlived its lease changes nothing.
 */
export class DynamoImportJobStore implements ImportJobStore {
  private readonly client: DynamoDBClient;
  private readonly tableName: string;
  private readonly now: () => number;

  public constructor(options: DynamoImportJobStoreOptions) {
    this.client = options.client;
    this.tableName = options.tableName;
    this.now = options.now ?? Date.now;
  }

  public async create(job: NewImportJob): Promise<ImportJobRecord | undefined> {
    const item: Item = {
      ...jobKey(job.id),
      id: { S: job.id },
      type: { S: job.type },
      s3Key: { S: job.s3Key },
      params: { S: JSON.stringify(job.params) },
      status: { S: 'pending' },
      createdAt: { N: String(this.now()) },
      attempts: { N: '0' },
      progress: { M: {} },
      ...(job.createdBy === null ? {} : { createdBy: { S: job.createdBy } }),
    };
    try {
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return undefined;
      }
      throw error;
    }
    return itemJob(item);
  }

  public async get(id: string): Promise<ImportJobRecord | undefined> {
    const result = await this.client.send(
      new GetItemCommand({ TableName: this.tableName, Key: jobKey(id), ConsistentRead: true }),
    );
    return result.Item === undefined ? undefined : itemJob(result.Item);
  }

  public async claim(id: string, lease: Lease): Promise<ImportJobRecord | undefined> {
    const now = this.now();
    const item = await this.update(id, {
      update:
        'SET #status = :running, leaseOwner = :owner, leaseUntil = :until, ' +
        'startedAt = if_not_exists(startedAt, :now), attempts = if_not_exists(attempts, :zero) + :one',
      condition:
        'attribute_exists(pk) AND (#status = :pending OR (#status = :running AND leaseUntil < :now))',
      values: {
        ':pending': { S: 'pending' },
        ':running': { S: 'running' },
        ':owner': { S: lease.owner },
        ':until': { N: String(now + lease.ttlMs) },
        ':now': { N: String(now) },
        ':zero': { N: '0' },
        ':one': { N: '1' },
      },
      returnNew: true,
    });
    return item === undefined ? undefined : itemJob(item);
  }

  public async renew(id: string, lease: Lease): Promise<boolean> {
    const done = await this.update(id, {
      update: 'SET leaseUntil = :until',
      condition: HELD,
      values: {
        ':until': { N: String(this.now() + lease.ttlMs) },
        ':running': { S: 'running' },
        ':owner': { S: lease.owner },
      },
    });
    return done !== undefined;
  }

  public async recordProgress(
    id: string,
    owner: string,
    progress: ScenarioProgress,
  ): Promise<boolean> {
    const done = await this.update(id, {
      update: 'SET progress.#scenario = :progress',
      condition: HELD,
      names: { '#scenario': progress.scenario },
      values: {
        ':progress': { S: JSON.stringify(progress) },
        ':running': { S: 'running' },
        ':owner': { S: owner },
      },
    });
    return done !== undefined;
  }

  public async finish(
    id: string,
    owner: string,
    status: 'succeeded' | 'failed',
    report: ImportReport,
  ): Promise<boolean> {
    const done = await this.update(id, {
      update: 'SET #status = :status, report = :report, finishedAt = :now REMOVE leaseUntil',
      condition: HELD,
      values: {
        ':status': { S: status },
        ':report': { S: JSON.stringify(report) },
        ':now': { N: String(this.now()) },
        ':running': { S: 'running' },
        ':owner': { S: owner },
      },
    });
    return done !== undefined;
  }

  /** Runs a conditional update; undefined when the condition failed. */
  private async update(
    id: string,
    request: {
      update: string;
      condition: string;
      values: Item;
      names?: Record<string, string>;
      returnNew?: boolean;
    },
  ): Promise<Item | undefined> {
    try {
      const result = await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: jobKey(id),
          UpdateExpression: request.update,
          ConditionExpression: request.condition,
          ExpressionAttributeNames: { '#status': 'status', ...request.names },
          ExpressionAttributeValues: request.values,
          ReturnValues: request.returnNew === true ? 'ALL_NEW' : 'NONE',
        }),
      );
      return result.Attributes ?? {};
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return undefined;
      }
      throw error;
    }
  }
}

/** The caller holds the job: it is running and the lease names it. */
const HELD = 'attribute_exists(pk) AND #status = :running AND leaseOwner = :owner';
