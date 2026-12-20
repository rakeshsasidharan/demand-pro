/**
 * Types of the store-agnostic consistency protocol (design/storage-consistency-protocol.md).
 * Nothing here knows about DynamoDB or S3: the protocol talks to {@link LogStore} and
 * {@link BlobStore}, which adapters implement later.
 */

/** What an entry of a scenario's log does. A `barrier` installs a new model version. */
export type EntryKind = 'edit' | 'hold' | 'import' | 'barrier';

/** One item of a scenario's log, `LOG#<version>`. Its existence is the commit. */
export interface LogItem {
  readonly scenarioId: string;
  /** 1, 2, 3 … with no gaps. The conditional put of this version is the lock. */
  readonly version: number;
  /** Unique per attempt; how an ambiguous write is told from somebody else's. */
  readonly commitId: string;
  readonly kind: EntryKind;
  /** The model version the entry was computed against. For a barrier, the one it installs. */
  readonly modelVersion: number;
  /** Where the entry's {@link Delta} lives. Absent for a barrier. */
  readonly deltaKey?: string;
  /** Epoch milliseconds, from the committer's clock. For diagnostics only. */
  readonly at: number;
}

/** Cell values and holds written by one entry. A `null` value means no data. */
export interface Delta {
  readonly cells: ReadonlyArray<readonly [key: string, value: number | null]>;
  readonly holds: ReadonlyArray<readonly [key: string, held: boolean]>;
  /** An import is split over several blobs; each is a {@link Delta} without parts. */
  readonly parts?: readonly string[];
}

/** The pointer to a scenario's latest base blob: a replica starts from here. */
export interface BaseRef {
  /** The log version the base blob holds the state of. 0 is the state a copy started from. */
  readonly baseVersion: number;
  readonly baseKey: string;
  readonly baseModelVersion: number;
}

/** `META` of a scenario. */
export interface ScenarioMeta extends BaseRef {
  readonly scenarioId: string;
  /** Raised by the restore runbook: replicas holding an older epoch reload from the base. */
  readonly epoch: number;
}

/**
 * The model-change fence. `revision` is the compare-and-set token. While `frozen` and not past
 * `expiresAt`, edits wait; once it is past, anyone may take over and roll the change forward.
 */
export interface Fence {
  readonly state: 'open' | 'frozen';
  readonly revision: number;
  /** The model version in force. While frozen, `target` is the one being installed. */
  readonly modelVersion: number;
  readonly freezeId?: string;
  readonly target?: number;
  readonly expiresAt?: number;
}

/** A condition on a write failed. `existing` is the stored item when the store reports it. */
export class ConditionFailedError extends Error {
  public constructor(
    message: string,
    public readonly existing?: LogItem,
  ) {
    super(message);
    this.name = 'ConditionFailedError';
  }
}

/** A throttle, timeout or 5xx. The operation may or may not have been applied. */
export class TransientStoreError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'TransientStoreError';
  }
}

export class BlobNotFoundError extends Error {
  public constructor(public readonly key: string) {
    super(`blob ${key} does not exist`);
    this.name = 'BlobNotFoundError';
  }
}

/** The log broke a rule of the protocol. Never expected; it stops the replica rather than guess. */
export class ProtocolViolationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ProtocolViolationError';
  }
}

/** A model change is in progress: retry shortly. */
export class ModelFrozenError extends Error {
  public constructor(public readonly retryAt: number) {
    super('the model is being changed');
    this.name = 'ModelFrozenError';
  }
}

/** A commit kept losing the race, or kept getting ambiguous answers, and gave up. */
export class CommitGaveUpError extends Error {
  public constructor(
    message: string,
    /** The id of the last attempt: pass to {@link findCommit} to learn whether it landed. */
    public readonly lastCommitId: string | undefined,
  ) {
    super(message);
    this.name = 'CommitGaveUpError';
  }
}

/**
 * The strongly consistent operations the protocol needs from DynamoDB (one table).
 * Every method names the DynamoDB feature it maps to.
 */
export interface LogStore {
  /** `PutItem` on `LOG#<version>` with `attribute_not_exists`. Throws {@link ConditionFailedError}. */
  putLogItem(item: LogItem): Promise<void>;
  /** `GetItem`, `ConsistentRead`. */
  getLogItem(scenarioId: string, version: number): Promise<LogItem | undefined>;
  /** `Query` `LOG#` with `sk > version`, ascending, `ConsistentRead`. */
  listLogItems(scenarioId: string, afterVersion: number, limit: number): Promise<LogItem[]>;
  /**
   * `BatchWriteItem` deletes of `LOG#1 … LOG#throughVersion`. Throws {@link ConditionFailedError}
   * when `throughVersion` is above the scenario's base version: the store enforces it.
   */
  deleteLogItems(scenarioId: string, throughVersion: number): Promise<number>;
  getMeta(scenarioId: string): Promise<ScenarioMeta | undefined>;
  /** `PutItem` with `attribute_not_exists`. */
  createMeta(meta: ScenarioMeta): Promise<void>;
  /** `UpdateItem` with `baseVersion = :expected`. Throws {@link ConditionFailedError}. */
  advanceBase(scenarioId: string, expectedBaseVersion: number, next: BaseRef): Promise<void>;
  /** `UpdateItem` raising `epoch` by one; the restore runbook calls it. */
  bumpEpoch(scenarioId: string): Promise<void>;
  /** `Query` of the scenario partition keys (a small GSI or a registry item). */
  listScenarioIds(): Promise<string[]>;
  getFence(): Promise<Fence>;
  /** `PutItem` with `revision = :expected`. Throws {@link ConditionFailedError}. */
  putFence(next: Fence, expectedRevision: number): Promise<void>;
}

export interface BlobInfo {
  readonly key: string;
  readonly lastModified: number;
}

/** The S3 operations the protocol needs. Blobs are immutable: a key is written once. */
export interface BlobStore {
  /** `PutObject`. Writing the same bytes again is allowed; different bytes throw. */
  put(key: string, bytes: string): Promise<void>;
  /** `GetObject`. Throws {@link BlobNotFoundError}. */
  get(key: string): Promise<string>;
  /** `ListObjectsV2`. */
  list(prefix: string): Promise<BlobInfo[]>;
  /** `DeleteObject` (a delete marker on a versioned bucket). */
  delete(key: string): Promise<void>;
}

export interface Clock {
  now(): number;
}

/** Everything the protocol functions need. */
export interface ProtocolContext {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  readonly clock: Clock;
  /** A unique id, such as a UUID. */
  readonly newId: () => string;
}

/** How many times an operation is retried on a {@link TransientStoreError}. */
export const TRANSIENT_RETRIES = 8;

/** Runs `operation`, repeating it while it throws {@link TransientStoreError}. */
export async function retryTransient<T>(
  operation: () => Promise<T>,
  attempts: number = TRANSIENT_RETRIES,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof TransientStoreError) || attempt >= attempts) {
        throw error;
      }
    }
  }
}
