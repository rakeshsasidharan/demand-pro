import {
  ConditionalCheckFailedException,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import type { CreateOverrideReason, OverrideReason, UpdateOverrideReason } from '@demandpro/domain';
import { CellRequestError } from './errors';
import type { ReasonLookup } from './replica_cell_services';

/** The reason codes of D22 as one document: the item `CONFIG/REASONS` (design §2). */
export interface ReasonsDocument {
  readonly reasons: readonly OverrideReason[];
  /** The id of the next reason; ids are never reused. */
  readonly nextId: number;
  /** Bumped by every write: the condition of the next one. */
  readonly rev: number;
}

export const EMPTY_REASONS: ReasonsDocument = { reasons: [], nextId: 1, rev: 0 };

/** The storage of the reasons item, with a conditional write on `rev`. */
export interface ReasonStore {
  load(): Promise<ReasonsDocument>;
  /** Writes `next` only while the stored `rev` is `expectedRev`. False when it has moved. */
  save(next: ReasonsDocument, expectedRev: number): Promise<boolean>;
}

export class MemoryReasonStore implements ReasonStore {
  private document: ReasonsDocument = EMPTY_REASONS;

  public load(): Promise<ReasonsDocument> {
    return Promise.resolve(this.document);
  }

  public save(next: ReasonsDocument, expectedRev: number): Promise<boolean> {
    if (this.document.rev !== expectedRev) {
      return Promise.resolve(false);
    }
    this.document = next;
    return Promise.resolve(true);
  }
}

const KEY = { pk: { S: 'CONFIG' }, sk: { S: 'REASONS' } };

export class DynamoReasonStore implements ReasonStore {
  public constructor(
    private readonly client: DynamoDBClient,
    private readonly tableName: string,
  ) {}

  public async load(): Promise<ReasonsDocument> {
    const result = await this.client.send(
      new GetItemCommand({ TableName: this.tableName, Key: KEY, ConsistentRead: true }),
    );
    const item = result.Item;
    if (item === undefined) {
      return EMPTY_REASONS;
    }
    return {
      reasons: JSON.parse(item['reasons']?.S ?? '[]') as OverrideReason[],
      nextId: Number(item['nextId']?.N ?? '1'),
      rev: Number(item['rev']?.N ?? '0'),
    };
  }

  public async save(next: ReasonsDocument, expectedRev: number): Promise<boolean> {
    const attributes = {
      ':reasons': { S: JSON.stringify(next.reasons) },
      ':nextId': { N: String(next.nextId) },
      ':rev': { N: String(next.rev) },
    };
    try {
      if (expectedRev === 0) {
        await this.client.send(
          new PutItemCommand({
            TableName: this.tableName,
            Item: {
              ...KEY,
              reasons: attributes[':reasons'],
              nextId: attributes[':nextId'],
              rev: attributes[':rev'],
            },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        );
      } else {
        await this.client.send(
          new UpdateItemCommand({
            TableName: this.tableName,
            Key: KEY,
            UpdateExpression: 'SET reasons = :reasons, nextId = :nextId, rev = :rev',
            ConditionExpression: 'rev = :expected',
            ExpressionAttributeValues: { ...attributes, ':expected': { N: String(expectedRev) } },
          }),
        );
      }
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return false;
      }
      throw error;
    }
  }
}

/** Races a change may lose before it gives up. Reason edits are rare, so this is generous. */
const MAX_ATTEMPTS = 10;

/**
 * Override reasons (D22) on the reasons item. A change reads the document, changes it in memory
 * and writes it back conditional on `rev`; code uniqueness is checked in code, which the same
 * condition makes safe: two creates of one code cannot both succeed.
 */
export class ReasonService implements ReasonLookup {
  public constructor(private readonly store: ReasonStore) {}

  /** Reason codes in display order; the picker shows the active ones, the admin page all. */
  public async list(options: { activeOnly: boolean }): Promise<OverrideReason[]> {
    const { reasons } = await this.store.load();
    return [...reasons]
      .filter((reason) => !options.activeOnly || reason.active)
      .sort((a, b) => a.sortOrder - b.sortOrder || Number(a.id) - Number(b.id));
  }

  public async activeByCode(codes: readonly string[]): Promise<ReadonlyMap<string, boolean>> {
    const { reasons } = await this.store.load();
    const wanted = new Set(codes);
    return new Map(
      reasons
        .filter((reason) => wanted.has(reason.code))
        .map((reason) => [reason.code, reason.active]),
    );
  }

  /** The name of each code, for the history. Codes that no longer exist are absent. */
  public async namesByCode(): Promise<ReadonlyMap<string, string>> {
    const { reasons } = await this.store.load();
    return new Map(reasons.map((reason) => [reason.code, reason.name]));
  }

  public create(input: CreateOverrideReason): Promise<OverrideReason> {
    return this.change((document) => {
      if (document.reasons.some((reason) => reason.code === input.code)) {
        throw new CellRequestError(
          409,
          'conflict',
          `The reason code "${input.code}" already exists`,
        );
      }
      const reason: OverrideReason = {
        id: String(document.nextId),
        code: input.code,
        name: input.name,
        active: input.active ?? true,
        sortOrder: input.sortOrder ?? Math.max(0, ...document.reasons.map((r) => r.sortOrder)) + 1,
      };
      return {
        next: { reasons: [...document.reasons, reason], nextId: document.nextId + 1, rev: 0 },
        result: reason,
      };
    });
  }

  public update(id: string, input: UpdateOverrideReason): Promise<OverrideReason> {
    return this.change((document) => {
      const existing = document.reasons.find((reason) => reason.id === id);
      if (existing === undefined) {
        throw new CellRequestError(404, 'not_found', `Override reason "${id}" does not exist`);
      }
      const reason: OverrideReason = {
        ...existing,
        name: input.name ?? existing.name,
        active: input.active ?? existing.active,
        sortOrder: input.sortOrder ?? existing.sortOrder,
      };
      return {
        next: {
          ...document,
          reasons: document.reasons.map((candidate) => (candidate.id === id ? reason : candidate)),
        },
        result: reason,
      };
    });
  }

  private async change<T>(
    work: (document: ReasonsDocument) => { next: ReasonsDocument; result: T },
  ): Promise<T> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const document = await this.store.load();
      const { next, result } = work(document);
      if (await this.store.save({ ...next, rev: document.rev + 1 }, document.rev)) {
        return result;
      }
    }
    throw new CellRequestError(
      409,
      'conflict',
      'The override reasons are being changed by others; try again',
    );
  }
}
