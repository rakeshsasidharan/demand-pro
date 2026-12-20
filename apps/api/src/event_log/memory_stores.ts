import { runOperation, type OperationHooks } from './fault_hooks';
import {
  BlobNotFoundError,
  ConditionFailedError,
  type BaseRef,
  type BlobInfo,
  type BlobStore,
  type Clock,
  type Fence,
  type LogItem,
  type LogStore,
  type ScenarioMeta,
} from './types';

/** An in-memory stand-in for the DynamoDB table, with its conditional-write semantics. */
export class MemoryLogStore implements LogStore {
  private readonly logs = new Map<string, Map<number, LogItem>>();
  private readonly metas = new Map<string, ScenarioMeta>();
  private fence: Fence;

  public constructor(
    initialModelVersion = 1,
    public hooks?: OperationHooks,
  ) {
    this.fence = { state: 'open', revision: 0, modelVersion: initialModelVersion };
  }

  private logOf(scenarioId: string): Map<number, LogItem> {
    let log = this.logs.get(scenarioId);
    if (log === undefined) {
      log = new Map();
      this.logs.set(scenarioId, log);
    }
    return log;
  }

  public putLogItem(item: LogItem): Promise<void> {
    return runOperation(this.hooks, 'putLogItem', () => {
      const log = this.logOf(item.scenarioId);
      const existing = log.get(item.version);
      if (existing !== undefined) {
        throw new ConditionFailedError(`LOG#${item.version} exists`, existing);
      }
      log.set(item.version, item);
    });
  }

  public getLogItem(scenarioId: string, version: number): Promise<LogItem | undefined> {
    return runOperation(this.hooks, 'getLogItem', () => this.logOf(scenarioId).get(version));
  }

  public listLogItems(scenarioId: string, afterVersion: number, limit: number): Promise<LogItem[]> {
    return runOperation(this.hooks, 'listLogItems', () =>
      [...this.logOf(scenarioId).values()]
        .filter((item) => item.version > afterVersion)
        .sort((a, b) => a.version - b.version)
        .slice(0, limit),
    );
  }

  public deleteLogItems(scenarioId: string, throughVersion: number): Promise<number> {
    return runOperation(this.hooks, 'deleteLogItems', () => {
      const meta = this.metas.get(scenarioId);
      if (meta === undefined || throughVersion > meta.baseVersion) {
        throw new ConditionFailedError('entries above the base version cannot be deleted');
      }
      let deleted = 0;
      for (const version of [...this.logOf(scenarioId).keys()]) {
        if (version <= throughVersion) {
          this.logOf(scenarioId).delete(version);
          deleted += 1;
        }
      }
      return deleted;
    });
  }

  public getMeta(scenarioId: string): Promise<ScenarioMeta | undefined> {
    return runOperation(this.hooks, 'getMeta', () => this.metas.get(scenarioId));
  }

  public createMeta(meta: ScenarioMeta): Promise<void> {
    return runOperation(this.hooks, 'createMeta', () => {
      if (this.metas.has(meta.scenarioId)) {
        throw new ConditionFailedError(`META of ${meta.scenarioId} exists`);
      }
      this.metas.set(meta.scenarioId, meta);
    });
  }

  public advanceBase(
    scenarioId: string,
    expectedBaseVersion: number,
    next: BaseRef,
  ): Promise<void> {
    return runOperation(this.hooks, 'advanceBase', () => {
      const meta = this.metas.get(scenarioId);
      if (meta === undefined || meta.baseVersion !== expectedBaseVersion) {
        throw new ConditionFailedError('the base pointer moved');
      }
      this.metas.set(scenarioId, { ...meta, ...next });
    });
  }

  public bumpEpoch(scenarioId: string): Promise<void> {
    return runOperation(this.hooks, 'bumpEpoch', () => {
      const meta = this.metas.get(scenarioId);
      if (meta !== undefined) {
        this.metas.set(scenarioId, { ...meta, epoch: meta.epoch + 1 });
      }
    });
  }

  public listScenarioIds(): Promise<string[]> {
    return runOperation(this.hooks, 'listScenarioIds', () => [...this.metas.keys()].sort());
  }

  public getFence(): Promise<Fence> {
    return runOperation(this.hooks, 'getFence', () => this.fence);
  }

  public putFence(next: Fence, expectedRevision: number): Promise<void> {
    return runOperation(this.hooks, 'putFence', () => {
      if (this.fence.revision !== expectedRevision) {
        throw new ConditionFailedError('the fence moved');
      }
      this.fence = next;
    });
  }

  /** Test access: every entry of a scenario that is still stored, by ascending version. */
  public entries(scenarioId: string): LogItem[] {
    return [...this.logOf(scenarioId).values()].sort((a, b) => a.version - b.version);
  }

  /** Test access: a restore to an earlier time, as the restore runbook would leave the table. */
  public restoreLog(scenarioId: string, keepThrough: number): void {
    for (const version of [...this.logOf(scenarioId).keys()]) {
      if (version > keepThrough) {
        this.logOf(scenarioId).delete(version);
      }
    }
  }
}

/** An in-memory stand-in for the S3 bucket. */
export class MemoryBlobStore implements BlobStore {
  private readonly objects = new Map<string, { bytes: string; lastModified: number }>();

  public constructor(
    private readonly clock: Clock,
    public hooks?: OperationHooks,
  ) {}

  public put(key: string, bytes: string): Promise<void> {
    return runOperation(this.hooks, 'blob.put', () => {
      const existing = this.objects.get(key);
      if (existing !== undefined && existing.bytes !== bytes) {
        throw new Error(`blob ${key} is immutable and the bytes differ`);
      }
      this.objects.set(key, { bytes, lastModified: existing?.lastModified ?? this.clock.now() });
    });
  }

  public get(key: string): Promise<string> {
    return runOperation(this.hooks, 'blob.get', () => {
      const object = this.objects.get(key);
      if (object === undefined) {
        throw new BlobNotFoundError(key);
      }
      return object.bytes;
    });
  }

  public list(prefix: string): Promise<BlobInfo[]> {
    return runOperation(this.hooks, 'blob.list', () =>
      [...this.objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, object]) => ({ key, lastModified: object.lastModified }))
        .sort((a, b) => (a.key < b.key ? -1 : 1)),
    );
  }

  public delete(key: string): Promise<void> {
    return runOperation(this.hooks, 'blob.delete', () => {
      this.objects.delete(key);
    });
  }

  public has(key: string): boolean {
    return this.objects.has(key);
  }

  public keys(): string[] {
    return [...this.objects.keys()].sort();
  }
}

/** A clock a test moves by hand. */
export class ManualClock implements Clock {
  public constructor(private current = 1_000_000) {}
  public now(): number {
    return this.current;
  }
  public advance(ms: number): void {
    this.current += ms;
  }
}
