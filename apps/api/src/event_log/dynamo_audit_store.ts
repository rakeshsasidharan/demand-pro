import {
  BatchWriteItemCommand,
  QueryCommand,
  type AttributeValue,
  type DynamoDBClient,
  type WriteRequest,
} from '@aws-sdk/client-dynamodb';
import type { DeltaAuditRow } from '../cube/cell_delta';
import {
  auditPartition,
  type AuditItem,
  type AuditPage,
  type AuditQuery,
  type AuditStore,
  type ModelLogItem,
} from './audit_projection';
import type { ModelChangeRecord } from './log_types';

type Item = Record<string, AttributeValue>;

const BATCH = 25;
const MAX_UNPROCESSED_ROUNDS = 8;

export function auditAttributes(item: AuditItem): Item {
  return {
    pk: { S: item.pk },
    sk: { S: item.sk },
    scenarioId: { S: item.scenarioId },
    measureId: { S: item.measureId },
    version: { N: String(item.version) },
    index: { N: String(item.index) },
    at: { N: String(item.at) },
    ...(item.user === null ? {} : { user: { S: item.user } }),
    // The row is read whole and never searched, so it is one JSON string.
    row: { S: JSON.stringify(item.row) },
    ...(item.changes === undefined ? {} : { changes: { B: item.changes } }),
    ...(item.changesKey === undefined ? {} : { changesKey: { S: item.changesKey } }),
  };
}

function itemAudit(item: Item): AuditItem {
  return {
    pk: item['pk']?.S as string,
    sk: item['sk']?.S as string,
    scenarioId: item['scenarioId']?.S as string,
    measureId: item['measureId']?.S as string,
    version: Number(item['version']?.N),
    index: Number(item['index']?.N),
    at: Number(item['at']?.N),
    user: item['user']?.S ?? null,
    row: JSON.parse(item['row']?.S as string) as DeltaAuditRow,
    ...(item['changes']?.B === undefined ? {} : { changes: item['changes'].B }),
    ...(item['changesKey']?.S === undefined ? {} : { changesKey: item['changesKey'].S }),
  };
}

export function modelLogAttributes(item: ModelLogItem): Item {
  return {
    pk: { S: item.pk },
    sk: { S: item.sk },
    version: { N: String(item.version) },
    at: { N: String(item.at) },
    change: { S: JSON.stringify(item.change) },
  };
}

function itemModelLog(item: Item): ModelLogItem {
  return {
    pk: 'MODELLOG',
    sk: item['sk']?.S as string,
    version: Number(item['version']?.N),
    at: Number(item['at']?.N),
    change: JSON.parse(item['change']?.S as string) as ModelChangeRecord,
  };
}

/** The audit trail in the log table (design §2): `AUDIT#<scenario>#<measure>` and `MODELLOG`. */
export class DynamoAuditStore implements AuditStore {
  public constructor(
    private readonly client: DynamoDBClient,
    private readonly tableName: string,
  ) {}

  public putAudit(items: readonly AuditItem[]): Promise<void> {
    return this.write(items.map(auditAttributes));
  }

  public putModelLog(items: readonly ModelLogItem[]): Promise<void> {
    return this.write(items.map(modelLogAttributes));
  }

  public async queryAudit(
    scenarioId: string,
    measureId: string,
    query: AuditQuery,
  ): Promise<AuditPage> {
    const page = await this.query(auditPartition(scenarioId, measureId), query);
    return {
      items: page.items.map(itemAudit),
      ...(page.next === undefined ? {} : { next: page.next }),
    };
  }

  public async queryModelLog(
    query: AuditQuery,
  ): Promise<{ items: readonly ModelLogItem[]; next?: string }> {
    const page = await this.query('MODELLOG', query);
    return {
      items: page.items.map(itemModelLog),
      ...(page.next === undefined ? {} : { next: page.next }),
    };
  }

  /** Newest first. `next` is the sort key to continue after, as `ExclusiveStartKey` takes it. */
  private async query(pk: string, query: AuditQuery): Promise<{ items: Item[]; next?: string }> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': { S: pk } },
        ScanIndexForward: false,
        Limit: query.limit,
        ...(query.startAfter === undefined
          ? {}
          : { ExclusiveStartKey: { pk: { S: pk }, sk: { S: query.startAfter } } }),
      }),
    );
    const items = result.Items ?? [];
    const last = result.LastEvaluatedKey?.['sk']?.S;
    return { items, ...(last === undefined ? {} : { next: last }) };
  }

  /** Batch writes of 25, retrying what DynamoDB leaves unprocessed. Puts are idempotent. */
  private async write(items: readonly Item[]): Promise<void> {
    for (let from = 0; from < items.length; from += BATCH) {
      let pending: WriteRequest[] = items
        .slice(from, from + BATCH)
        .map((Item) => ({ PutRequest: { Item } }));
      for (let round = 0; pending.length > 0; round += 1) {
        if (round >= MAX_UNPROCESSED_ROUNDS) {
          throw new Error(`DynamoDB left ${pending.length} audit items unprocessed`);
        }
        const result = await this.client.send(
          new BatchWriteItemCommand({ RequestItems: { [this.tableName]: pending } }),
        );
        pending = result.UnprocessedItems?.[this.tableName] ?? [];
      }
    }
  }
}
