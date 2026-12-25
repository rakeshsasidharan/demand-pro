import { MAX_SWITCH_ENTRIES, type BlobStore, type LogStore, type ModelSwitch } from './log_store';
import type { GcBlobStore, StoredObject } from './blob_gc';
import type { DrBucket } from './dr_bundle';
import {
  auditPartition,
  type AuditItem,
  type AuditPage,
  type AuditQuery,
  type AuditStore,
  type ModelLogItem,
} from './audit_projection';
import type { BasePointer, LogEntry, ModelHead } from './log_types';

/** A store call that can be made to fail. */
export type FaultPoint =
  | 'tail'
  | 'range'
  | 'get'
  | 'append'
  | 'basePointer'
  | 'advanceBase'
  | 'modelHead'
  | 'switchModel'
  | 'expireThrough'
  | 'blobGet'
  | 'blobPut';

/**
 * What a call does instead of succeeding plainly:
 * - `fail_before`: throws and changes nothing (a request that never arrived).
 * - `fail_after`: makes its change, then throws (a timeout after the write landed).
 * - `lost_ack`: makes its change, then reports its condition as failed (an SDK retry of a write
 *   that had landed). Reads treat both of these like `fail_before`.
 */
export type Fault = 'none' | 'fail_before' | 'fail_after' | 'lost_ack';

export type FaultPlan = (point: FaultPoint) => Fault;

export const NO_FAULTS: FaultPlan = () => 'none';

export class InjectedStoreError extends Error {
  public constructor(point: FaultPoint, fault: Fault) {
    super(`injected ${fault} on ${point}`);
    this.name = 'InjectedStoreError';
  }
}

export interface MemoryLogStoreOptions {
  readonly faults?: FaultPlan;
  readonly initialModelVersion?: number;
  /**
   * `deferred` (default) keeps expired entries readable, as DynamoDB TTL deletes them only
   * after the restore window. `immediate` removes them at once, to exercise catch-up gaps.
   */
  readonly expiry?: 'deferred' | 'immediate';
}

/** A restore point of a `MemoryLogStore`: the whole table at one moment. */
export interface MemoryLogSnapshot {
  readonly live: ReadonlyMap<string, ReadonlyMap<number, LogEntry>>;
  readonly archive: ReadonlyMap<string, ReadonlyMap<number, LogEntry>>;
  readonly pointers: ReadonlyMap<string, BasePointer>;
  readonly head: ModelHead;
}

function copyEntry(entry: LogEntry): LogEntry {
  return entry.payload === undefined
    ? { ...entry }
    : { ...entry, payload: Uint8Array.from(entry.payload) };
}

function copyLog(
  log: ReadonlyMap<string, ReadonlyMap<number, LogEntry>>,
): Map<string, Map<number, LogEntry>> {
  return new Map(
    [...log].map(([id, entries]) => [
      id,
      new Map([...entries].map(([version, entry]) => [version, copyEntry(entry)])),
    ]),
  );
}

/**
 * The log with DynamoDB's guarantees: strongly consistent reads, conditional puts on the
 * version, a forward-only pointer, and an all-or-nothing model switch. For tests and local
 * development. Every entry ever written stays in `history`, expired or not, for inspection.
 */
export class MemoryLogStore implements LogStore {
  private readonly live = new Map<string, Map<number, LogEntry>>();
  private readonly archive = new Map<string, Map<number, LogEntry>>();
  private readonly pointers = new Map<string, BasePointer>();
  private head: ModelHead;
  public faults: FaultPlan;
  private readonly expiry: 'deferred' | 'immediate';

  public constructor(options: MemoryLogStoreOptions = {}) {
    this.faults = options.faults ?? NO_FAULTS;
    this.head = { version: options.initialModelVersion ?? 1 };
    this.expiry = options.expiry ?? 'deferred';
  }

  public tail(scenarioId: string): Promise<LogEntry | undefined> {
    return this.read('tail', () => {
      const entries = this.live.get(scenarioId);
      if (entries === undefined || entries.size === 0) {
        return undefined;
      }
      return entries.get(Math.max(...entries.keys()));
    });
  }

  public range(scenarioId: string, from: number, to: number): Promise<LogEntry[]> {
    return this.read('range', () =>
      [...(this.live.get(scenarioId)?.values() ?? [])]
        .filter((entry) => entry.version >= from && entry.version <= to)
        .sort((a, b) => a.version - b.version),
    );
  }

  public get(scenarioId: string, version: number): Promise<LogEntry | undefined> {
    return this.read('get', () => this.live.get(scenarioId)?.get(version));
  }

  public append(entry: LogEntry): Promise<boolean> {
    return this.write('append', () => {
      const entries = this.live.get(entry.scenarioId);
      if (
        entries?.has(entry.version) === true ||
        this.archive.get(entry.scenarioId)?.has(entry.version) === true
      ) {
        return false;
      }
      this.put(entry);
      return true;
    });
  }

  public basePointer(scenarioId: string): Promise<BasePointer | undefined> {
    return this.read('basePointer', () => this.pointers.get(scenarioId));
  }

  public advanceBase(pointer: BasePointer): Promise<boolean> {
    return this.write('advanceBase', () => {
      const current = this.pointers.get(pointer.scenarioId);
      if (current !== undefined && current.version >= pointer.version) {
        return false;
      }
      this.pointers.set(pointer.scenarioId, { ...pointer });
      return true;
    });
  }

  public modelHead(): Promise<ModelHead> {
    return this.read('modelHead', () => ({ ...this.head }));
  }

  public switchModel(change: ModelSwitch): Promise<boolean> {
    // DynamoDB refuses a transaction of more than 100 items before running it.
    if (change.entries.length > MAX_SWITCH_ENTRIES) {
      return Promise.reject(
        new RangeError(
          `a model switch holds at most ${MAX_SWITCH_ENTRIES} entries, got ${change.entries.length}`,
        ),
      );
    }
    return this.write('switchModel', () => {
      if (this.head.version !== change.expectedHead) {
        return false;
      }
      const taken = change.entries.some(
        (entry) =>
          this.live.get(entry.scenarioId)?.has(entry.version) === true ||
          this.archive.get(entry.scenarioId)?.has(entry.version) === true,
      );
      if (taken) {
        return false;
      }
      this.head = { ...change.nextHead };
      change.entries.forEach((entry) => {
        this.put(entry);
      });
      return true;
    });
  }

  public expireThrough(scenarioId: string, version: number): Promise<void> {
    return this.write('expireThrough', () => {
      if (this.expiry === 'immediate') {
        const entries = this.live.get(scenarioId);
        for (const key of [...(entries?.keys() ?? [])]) {
          if (key <= version) {
            entries?.delete(key);
          }
        }
      }
      return true;
    }).then(() => undefined);
  }

  /** Every entry ever written for the scenario, including expired ones, by version. */
  public history(scenarioId: string): LogEntry[] {
    return [...(this.archive.get(scenarioId)?.values() ?? [])].sort(
      (a, b) => a.version - b.version,
    );
  }

  public scenarioIds(): string[] {
    return [...this.archive.keys()];
  }

  public pointerOf(scenarioId: string): BasePointer | undefined {
    return this.pointers.get(scenarioId);
  }

  public currentModelVersion(): number {
    return this.head.version;
  }

  /** The whole table as it is now: a restore point for `restore`. */
  public snapshot(): MemoryLogSnapshot {
    return {
      live: copyLog(this.live),
      archive: copyLog(this.archive),
      pointers: new Map([...this.pointers].map(([id, pointer]) => [id, { ...pointer }])),
      head: { ...this.head },
    };
  }

  /**
   * Simulates a DynamoDB point-in-time restore: every entry, pointer and the model head return
   * to the restore point, for all scenarios at once. Blobs are untouched, as S3 is not restored.
   */
  public restore(point: MemoryLogSnapshot): void {
    for (const [target, source] of [
      [this.live, point.live],
      [this.archive, point.archive],
    ] as const) {
      target.clear();
      copyLog(source).forEach((entries, id) => target.set(id, entries));
    }
    this.pointers.clear();
    point.pointers.forEach((pointer, id) => this.pointers.set(id, { ...pointer }));
    this.head = { ...point.head };
  }

  private put(entry: LogEntry): void {
    for (const map of [this.live, this.archive]) {
      const entries = map.get(entry.scenarioId) ?? new Map<number, LogEntry>();
      entries.set(entry.version, copyEntry(entry));
      map.set(entry.scenarioId, entries);
    }
  }

  private read<T>(point: FaultPoint, work: () => T): Promise<T> {
    const fault = this.faults(point);
    if (fault !== 'none') {
      return Promise.reject(new InjectedStoreError(point, fault));
    }
    return Promise.resolve(work());
  }

  private write(point: FaultPoint, work: () => boolean): Promise<boolean> {
    const fault = this.faults(point);
    if (fault === 'fail_before') {
      return Promise.reject(new InjectedStoreError(point, fault));
    }
    const done = work();
    if (fault === 'fail_after') {
      return Promise.reject(new InjectedStoreError(point, fault));
    }
    return Promise.resolve(fault === 'lost_ack' ? false : done);
  }
}

/** Blobs with S3's guarantees for this protocol: conditional create, immutable objects. */
export class MemoryBlobStore implements BlobStore {
  private readonly objects = new Map<string, Uint8Array>();
  public faults: FaultPlan;

  public constructor(faults: FaultPlan = NO_FAULTS) {
    this.faults = faults;
  }

  public get(key: string): Promise<Uint8Array | undefined> {
    const fault = this.faults('blobGet');
    if (fault !== 'none') {
      return Promise.reject(new InjectedStoreError('blobGet', fault));
    }
    const body = this.objects.get(key);
    return Promise.resolve(body === undefined ? undefined : Uint8Array.from(body));
  }

  public putIfAbsent(key: string, body: Uint8Array): Promise<boolean> {
    const fault = this.faults('blobPut');
    if (fault === 'fail_before') {
      return Promise.reject(new InjectedStoreError('blobPut', fault));
    }
    const written = !this.objects.has(key);
    if (written) {
      this.objects.set(key, Uint8Array.from(body));
    }
    if (fault === 'fail_after') {
      return Promise.reject(new InjectedStoreError('blobPut', fault));
    }
    return Promise.resolve(fault === 'lost_ack' ? false : written);
  }

  public has(key: string): boolean {
    return this.objects.has(key);
  }

  public keys(): string[] {
    return [...this.objects.keys()];
  }

  /** Removes an object, as the garbage collector's store does. */
  protected remove(key: string): void {
    this.objects.delete(key);
  }
}

/** A blob store the garbage collector can list, tag and delete from, in memory. */
export class MemoryGcBlobStore extends MemoryBlobStore implements GcBlobStore {
  private readonly modified = new Map<string, number>();
  private readonly tags = new Map<string, number>();

  public constructor(
    private readonly clock: () => number = Date.now,
    faults: FaultPlan = NO_FAULTS,
  ) {
    super(faults);
  }

  public override async putIfAbsent(key: string, body: Uint8Array): Promise<boolean> {
    const written = await super.putIfAbsent(key, body);
    if (written) {
      this.modified.set(key, this.clock());
    }
    return written;
  }

  public list(prefix: string): Promise<StoredObject[]> {
    return Promise.resolve(
      this.keys()
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key, lastModified: this.modified.get(key) ?? 0 })),
    );
  }

  public retiredAt(key: string): Promise<number | undefined> {
    return Promise.resolve(this.tags.get(key));
  }

  public retire(key: string, at: number): Promise<void> {
    this.tags.set(key, at);
    return Promise.resolve();
  }

  public unretire(key: string): Promise<void> {
    this.tags.delete(key);
    return Promise.resolve();
  }

  public delete(key: string): Promise<void> {
    this.remove(key);
    this.tags.delete(key);
    this.modified.delete(key);
    return Promise.resolve();
  }
}

/** The DR bucket in memory: blobs and exports under their keys. */
export class MemoryDrBucket extends MemoryBlobStore implements DrBucket {
  public exists(key: string): Promise<boolean> {
    return Promise.resolve(this.has(key));
  }

  public async copyFrom(source: BlobStore, key: string): Promise<boolean> {
    const body = await source.get(key);
    if (body === undefined) {
      return false;
    }
    await this.putIfAbsent(key, body);
    return true;
  }

  public async put(key: string, body: Uint8Array): Promise<void> {
    this.remove(key);
    await this.putIfAbsent(key, body);
  }

  public list(prefix: string): Promise<string[]> {
    return Promise.resolve(this.keys().filter((key) => key.startsWith(prefix)));
  }

  public delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      this.remove(key);
    }
    return Promise.resolve();
  }
}

/** The audit projection in memory, with the semantics of the DynamoDB one. */
export class MemoryAuditStore implements AuditStore {
  private readonly audit = new Map<string, AuditItem>();
  private readonly modelLog = new Map<string, ModelLogItem>();

  public putAudit(items: readonly AuditItem[]): Promise<void> {
    for (const item of items) {
      this.audit.set(`${item.pk}|${item.sk}`, item);
    }
    return Promise.resolve();
  }

  public putModelLog(items: readonly ModelLogItem[]): Promise<void> {
    for (const item of items) {
      this.modelLog.set(item.sk, item);
    }
    return Promise.resolve();
  }

  public queryAudit(scenarioId: string, measureId: string, query: AuditQuery): Promise<AuditPage> {
    const partition = auditPartition(scenarioId, measureId);
    return Promise.resolve(
      page(
        [...this.audit.values()].filter((item) => item.pk === partition),
        query,
      ),
    );
  }

  public queryModelLog(
    query: AuditQuery,
  ): Promise<{ items: readonly ModelLogItem[]; next?: string }> {
    return Promise.resolve(page([...this.modelLog.values()], query));
  }

  /** Every item, for tests. */
  public get size(): number {
    return this.audit.size + this.modelLog.size;
  }
}

function page<T extends { readonly sk: string }>(
  items: readonly T[],
  query: AuditQuery,
): { items: readonly T[]; next?: string } {
  const newestFirst = [...items]
    .sort((a, b) => (a.sk < b.sk ? 1 : a.sk > b.sk ? -1 : 0))
    .filter((item) => query.startAfter === undefined || item.sk < query.startAfter);
  const taken = newestFirst.slice(0, query.limit);
  const last = taken[taken.length - 1];
  return newestFirst.length > query.limit && last !== undefined
    ? { items: taken, next: last.sk }
    : { items: taken };
}
