import {
  ConditionalCheckFailedException,
  CreateTableCommand,
  DescribeTableCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ResourceInUseException,
  TransactionCanceledException,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  UpdateTimeToLiveCommand,
  type AttributeValue,
  type DynamoDBClient,
  type TransactWriteItem,
} from '@aws-sdk/client-dynamodb';
import { MAX_SWITCH_ENTRIES, type LogStore, type ModelSwitch } from './log_store';
import {
  CorruptLogError,
  type BasePointer,
  type EntryKind,
  type LogEntry,
  type ModelChangeRecord,
  type ModelHead,
} from './log_types';

/** Log entries below a base stay readable this long, so a point-in-time restore finds them (§7.1). */
export const DEFAULT_EXPIRY_SECONDS = 3 * 24 * 60 * 60;

export interface DynamoLogStoreOptions {
  readonly client: DynamoDBClient;
  readonly tableName: string;
  /** The model version before any change, while the table has no `MODEL/HEAD` item. Default 1. */
  readonly initialModelVersion?: number;
  /** Delay before DynamoDB TTL may delete an entry a base covers. Default 3 days. */
  readonly expirySeconds?: number;
  readonly now?: () => number;
}

type Item = Record<string, AttributeValue>;

const ENTRY_KINDS: ReadonlySet<string> = new Set(['genesis', 'delta', 'base', 'freeze', 'thaw']);

function scenarioKey(scenarioId: string): string {
  return `SCN#${scenarioId}`;
}

function versionKey(version: number): string {
  return `V#${String(version).padStart(12, '0')}`;
}

const MODEL_KEY: Item = { pk: { S: 'MODEL' }, sk: { S: 'HEAD' } };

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

/** A log entry as a DynamoDB item (design §2). Optional fields are left out, never stored empty. */
export function entryItem(entry: LogEntry): Item {
  const item: Item = {
    pk: { S: scenarioKey(entry.scenarioId) },
    sk: { S: versionKey(entry.version) },
    scenarioId: { S: entry.scenarioId },
    version: { N: String(entry.version) },
    commitId: { S: entry.commitId },
    attempt: { N: String(entry.attempt) },
    epoch: { N: String(entry.epoch) },
    kind: { S: entry.kind },
    at: { N: String(entry.at) },
  };
  if (entry.payload !== undefined) {
    item['payload'] = { B: entry.payload };
  }
  if (entry.blobKey !== undefined) {
    item['blobKey'] = { S: entry.blobKey };
  }
  if (entry.modelKey !== undefined) {
    item['modelKey'] = { S: entry.modelKey };
  }
  if (entry.freezeUntil !== undefined) {
    item['freezeUntil'] = { N: String(entry.freezeUntil) };
  }
  if (entry.user !== undefined) {
    item['user'] = { S: entry.user };
  }
  return item;
}

const CHANGE_ACTIONS = new Set<ModelChangeRecord['action']>([
  'create',
  'update',
  'delete',
  'copy',
  'generate',
]);

/** The attributes of the head item that record the change which moved it. */
function changeAttributes(change: ModelChangeRecord): Item {
  return {
    changeUser: { S: change.user },
    changeEntity: { S: change.entity },
    changeEntityId: change.entityId === null ? { NULL: true } : { S: change.entityId },
    changeAction: { S: change.action },
    changeSummary: { S: JSON.stringify(change.summary) },
  };
}

/** The inverse of `changeAttributes`; a head without them was written by no recorded change. */
export function itemChange(item: Item): ModelChangeRecord | undefined {
  const user = text(item, 'changeUser');
  if (user === undefined) {
    return undefined;
  }
  const action = required(text(item, 'changeAction'), item, 'changeAction');
  if (!CHANGE_ACTIONS.has(action as ModelChangeRecord['action'])) {
    throw new CorruptLogError(`the model head records the unknown action ${action}`);
  }
  return {
    user,
    entity: required(text(item, 'changeEntity'), item, 'changeEntity'),
    entityId: text(item, 'changeEntityId') ?? null,
    action: action as ModelChangeRecord['action'],
    summary: JSON.parse(required(text(item, 'changeSummary'), item, 'changeSummary')) as Record<
      string,
      unknown
    >,
  };
}

/** The inverse of `entryItem`. An item that does not read as an entry is corruption. */
export function itemEntry(item: Item): LogEntry {
  const kind = required(text(item, 'kind'), item, 'kind');
  if (!ENTRY_KINDS.has(kind)) {
    throw new CorruptLogError(`item ${text(item, 'pk')}/${text(item, 'sk')} has kind ${kind}`);
  }
  const payload = item['payload']?.B;
  const blobKey = text(item, 'blobKey');
  const modelKey = text(item, 'modelKey');
  const freezeUntil = number(item, 'freezeUntil');
  const user = text(item, 'user');
  return {
    scenarioId: required(text(item, 'scenarioId'), item, 'scenarioId'),
    version: required(number(item, 'version'), item, 'version'),
    commitId: required(text(item, 'commitId'), item, 'commitId'),
    attempt: required(number(item, 'attempt'), item, 'attempt'),
    epoch: required(number(item, 'epoch'), item, 'epoch'),
    kind: kind as EntryKind,
    at: required(number(item, 'at'), item, 'at'),
    ...(payload === undefined ? {} : { payload }),
    ...(blobKey === undefined ? {} : { blobKey }),
    ...(modelKey === undefined ? {} : { modelKey }),
    ...(freezeUntil === undefined ? {} : { freezeUntil }),
    ...(user === undefined ? {} : { user }),
  };
}

/**
 * The scenario log in one DynamoDB table (design §2). Every read is strongly consistent and
 * every write is conditional, which is all the protocol needs (§6):
 *
 * - `append` puts `V#<version>` only if it does not exist: the entry is the lock;
 * - `switchModel` is one `TransactWriteItems` (the head plus up to 99 entries);
 * - `advanceBase` only moves the base pointer forward.
 *
 * A write whose response is lost may have landed. An SDK retry of such a write then fails its
 * condition and reports `false`; callers already resolve this by commit id (§5.2) or by reading
 * a witness slot (§5.3).
 */
export class DynamoLogStore implements LogStore {
  private readonly client: DynamoDBClient;
  private readonly tableName: string;
  private readonly initialModelVersion: number;
  private readonly expirySeconds: number;
  private readonly now: () => number;

  public constructor(options: DynamoLogStoreOptions) {
    this.client = options.client;
    this.tableName = options.tableName;
    this.initialModelVersion = options.initialModelVersion ?? 1;
    this.expirySeconds = options.expirySeconds ?? DEFAULT_EXPIRY_SECONDS;
    this.now = options.now ?? Date.now;
  }

  public async tail(scenarioId: string): Promise<LogEntry | undefined> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: {
          ':pk': { S: scenarioKey(scenarioId) },
          ':prefix': { S: 'V#' },
        },
        ScanIndexForward: false,
        Limit: 1,
        ConsistentRead: true,
      }),
    );
    const item = result.Items?.[0];
    return item === undefined ? undefined : itemEntry(item);
  }

  public async range(scenarioId: string, from: number, to: number): Promise<LogEntry[]> {
    if (to < from) {
      return [];
    }
    const entries: LogEntry[] = [];
    let start: Item | undefined;
    do {
      const result = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
          ExpressionAttributeValues: {
            ':pk': { S: scenarioKey(scenarioId) },
            ':from': { S: versionKey(from) },
            ':to': { S: versionKey(to) },
          },
          ConsistentRead: true,
          ...(start === undefined ? {} : { ExclusiveStartKey: start }),
        }),
      );
      for (const item of result.Items ?? []) {
        entries.push(itemEntry(item));
      }
      start = result.LastEvaluatedKey;
    } while (start !== undefined);
    return entries;
  }

  public async get(scenarioId: string, version: number): Promise<LogEntry | undefined> {
    const result = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: { pk: { S: scenarioKey(scenarioId) }, sk: { S: versionKey(version) } },
        ConsistentRead: true,
      }),
    );
    return result.Item === undefined ? undefined : itemEntry(result.Item);
  }

  public async append(entry: LogEntry): Promise<boolean> {
    try {
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: entryItem(entry),
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return false;
      }
      throw error;
    }
  }

  public async basePointer(scenarioId: string): Promise<BasePointer | undefined> {
    const result = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: { pk: { S: scenarioKey(scenarioId) }, sk: { S: 'BASE' } },
        ConsistentRead: true,
      }),
    );
    const item = result.Item;
    if (item === undefined) {
      return undefined;
    }
    return {
      scenarioId,
      version: required(number(item, 'version'), item, 'version'),
      epoch: required(number(item, 'epoch'), item, 'epoch'),
      blobKey: required(text(item, 'blobKey'), item, 'blobKey'),
    };
  }

  public async advanceBase(pointer: BasePointer): Promise<boolean> {
    try {
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: {
            pk: { S: scenarioKey(pointer.scenarioId) },
            sk: { S: 'BASE' },
            version: { N: String(pointer.version) },
            epoch: { N: String(pointer.epoch) },
            blobKey: { S: pointer.blobKey },
          },
          ConditionExpression: 'attribute_not_exists(pk) OR version < :version',
          ExpressionAttributeValues: { ':version': { N: String(pointer.version) } },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return false;
      }
      throw error;
    }
  }

  public async modelHead(): Promise<ModelHead> {
    const result = await this.client.send(
      new GetItemCommand({ TableName: this.tableName, Key: MODEL_KEY, ConsistentRead: true }),
    );
    const item = result.Item;
    if (item === undefined) {
      return { version: this.initialModelVersion };
    }
    const modelKey = text(item, 'modelKey');
    const change = itemChange(item);
    return {
      version: required(number(item, 'version'), item, 'version'),
      ...(modelKey === undefined ? {} : { modelKey }),
      ...(change === undefined ? {} : { change }),
    };
  }

  public async switchModel(change: ModelSwitch): Promise<boolean> {
    if (change.entries.length > MAX_SWITCH_ENTRIES) {
      throw new RangeError(
        `a model switch holds at most ${MAX_SWITCH_ENTRIES} entries, got ${change.entries.length}`,
      );
    }
    const head: Item = { ...MODEL_KEY, version: { N: String(change.nextHead.version) } };
    if (change.nextHead.modelKey !== undefined) {
      head['modelKey'] = { S: change.nextHead.modelKey };
    }
    if (change.nextHead.change !== undefined) {
      Object.assign(head, changeAttributes(change.nextHead.change));
    }
    // Before the first change the table has no head item; it stands for the initial version.
    const headCondition =
      change.expectedHead === this.initialModelVersion
        ? 'attribute_not_exists(pk) OR version = :expected'
        : 'version = :expected';
    const items: TransactWriteItem[] = [
      {
        Put: {
          TableName: this.tableName,
          Item: head,
          ConditionExpression: headCondition,
          ExpressionAttributeValues: { ':expected': { N: String(change.expectedHead) } },
        },
      },
      ...change.entries.map((entry): TransactWriteItem => ({
        Put: {
          TableName: this.tableName,
          Item: entryItem(entry),
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      })),
    ];
    try {
      await this.client.send(new TransactWriteItemsCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      if (error instanceof TransactionCanceledException) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Sets `ttl` on the entries up to `version` that have none. DynamoDB deletes them some time
   * after it passes, so until then they stay readable, as a restore needs (§7.1).
   */
  public async expireThrough(scenarioId: string, version: number): Promise<void> {
    const ttl = String(Math.floor(this.now() / 1000) + this.expirySeconds);
    let start: Item | undefined;
    do {
      const result = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
          FilterExpression: 'attribute_not_exists(#ttl)',
          ProjectionExpression: 'pk, sk',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: {
            ':pk': { S: scenarioKey(scenarioId) },
            ':from': { S: versionKey(1) },
            ':to': { S: versionKey(version) },
          },
          ...(start === undefined ? {} : { ExclusiveStartKey: start }),
        }),
      );
      for (const item of result.Items ?? []) {
        await this.client
          .send(
            new UpdateItemCommand({
              TableName: this.tableName,
              Key: { pk: required(item['pk'], item, 'pk'), sk: required(item['sk'], item, 'sk') },
              UpdateExpression: 'SET #ttl = :ttl',
              ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#ttl)',
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: { ':ttl': { N: ttl } },
            }),
          )
          .catch((error: unknown) => {
            // A concurrent compaction set it first, or TTL already deleted the entry.
            if (!(error instanceof ConditionalCheckFailedException)) {
              throw error;
            }
          });
      }
      start = result.LastEvaluatedKey;
    } while (start !== undefined);
  }
}

/**
 * Creates the log table for local development and tests: on demand, `pk`/`sk`, TTL on `ttl`.
 * In AWS the CDK stack owns the table (research item 11). Does nothing if it exists.
 */
export async function createLogTable(client: DynamoDBClient, tableName: string): Promise<void> {
  try {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
      }),
    );
  } catch (error) {
    if (!(error instanceof ResourceInUseException)) {
      throw error;
    }
  }
  for (;;) {
    const described = await client.send(new DescribeTableCommand({ TableName: tableName }));
    if (described.Table?.TableStatus === 'ACTIVE') {
      break;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  await client
    .send(
      new UpdateTimeToLiveCommand({
        TableName: tableName,
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      }),
    )
    .catch((error: unknown) => {
      // Enabling TTL twice is an error in AWS; the table is ready either way.
      if (!(error instanceof Error && /already enabled/i.test(error.message))) {
        throw error;
      }
    });
}
