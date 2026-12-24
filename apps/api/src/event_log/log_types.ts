/**
 * Types of the scenario log: the source of truth for planning values once they move from
 * PostgreSQL to S3 blobs and DynamoDB (design/storage-consistency-protocol.md).
 *
 * Every scenario has one append-only log. Entry `n` exists only if entries `1..n-1` were read
 * when it was written, so versions are contiguous. An entry is written with a conditional put
 * on its version, which makes the entry itself the lock: two writers that read the same tail
 * race for the same key and exactly one wins.
 */

/**
 * What an entry does to the scenario:
 * - `genesis`: version 1. Starts the scenario, empty or from a base blob (a copy).
 * - `delta`: changes some cells (and holds). The payload is inline or in a blob.
 * - `base`: replaces the whole state with a blob (a large import).
 * - `freeze`: a model change is in progress. No value entry may follow until a `thaw`.
 * - `thaw`: ends a freeze. Its epoch is the model version the scenario runs under from here.
 */
export type EntryKind = 'genesis' | 'delta' | 'base' | 'freeze' | 'thaw';

export interface LogEntry {
  readonly scenarioId: string;
  /** 1-based and contiguous within a scenario. */
  readonly version: number;
  /**
   * Idempotency key of the request that wrote the entry. A writer that cannot tell whether its
   * put landed (a timeout, or an SDK retry that finds its own write) looks for this id.
   */
  readonly commitId: string;
  /** Which attempt of the request wrote the entry, so the writer can return that attempt's result. */
  readonly attempt: number;
  /** The model version the entry was computed against. */
  readonly epoch: number;
  readonly kind: EntryKind;
  /** Inline payload of a `delta`. */
  readonly payload?: Uint8Array;
  /** Blob holding the payload of a `delta`, or the state of a `genesis` copy or a `base`. */
  readonly blobKey?: string;
  /**
   * The model document of `epoch`, on a `genesis` and on a `thaw` that raises the epoch: the
   * layout a replica rebases its state onto (design §13). Absent on a thaw that keeps the epoch.
   */
  readonly modelKey?: string;
  /** Epoch milliseconds after which a `freeze` no longer blocks writers (an abandoned change). */
  readonly freezeUntil?: number;
  /** Epoch milliseconds, for the audit trail. */
  readonly at: number;
  readonly user?: string;
}

/** Where a replica may start loading: a blob holding the whole state at `version`. */
export interface BasePointer {
  readonly scenarioId: string;
  readonly version: number;
  readonly epoch: number;
  readonly blobKey: string;
}

/** What a model change did, recorded on the head it moves to (it replaces `model_change` rows). */
export interface ModelChangeRecord {
  /** The signed-in user who made the change. */
  readonly user: string;
  /** What kind of object changed, for example `dimension`, `dimension_level` or `member`. */
  readonly entity: string;
  /** The object's id; `null` when the change has no single object. */
  readonly entityId: string | null;
  readonly action: 'create' | 'update' | 'delete' | 'copy' | 'generate';
  /** The change's details, such as `{ changes: { name: { from, to } } }`. */
  readonly summary: Readonly<Record<string, unknown>>;
}

/** The current model version. The model document itself is stored elsewhere (research item 5). */
export interface ModelHead {
  readonly version: number;
  /** The model document of this version (design §13). */
  readonly modelKey?: string;
  /** The change that moved the model to this version. */
  readonly change?: ModelChangeRecord;
}

/** The log of a scenario has a gap or an entry out of place: the store is corrupt. */
export class CorruptLogError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CorruptLogError';
  }
}

/** A model change holds the scenario. Retry after a short wait. */
export class ModelChangingError extends Error {
  public constructor(scenarioId: string) {
    super(`a model change is in progress for scenario ${scenarioId}; try again shortly`);
    this.name = 'ModelChangingError';
  }
}

/** Too many concurrent writers: the commit gave up. Retry after a short wait. */
export class ScenarioBusyError extends Error {
  public constructor(scenarioId: string, attempts: number) {
    super(`scenario ${scenarioId} is busy: the edit lost ${attempts} races in a row`);
    this.name = 'ScenarioBusyError';
  }
}

/**
 * The store failed while a model change was switching, and kept failing while its outcome was
 * checked. The change either happened everywhere or nowhere, and every scenario is consistent
 * either way; read the model head to find out, and validate again before any retry.
 */
export class ModelChangeOutcomeUnknownError extends Error {
  public constructor(commitId: string) {
    super(`model change ${commitId} may or may not have been applied; read the model to find out`);
    this.name = 'ModelChangeOutcomeUnknownError';
  }
}

/** The scenario does not exist (it has no genesis entry). */
export class UnknownScenarioError extends Error {
  public constructor(scenarioId: string) {
    super(`unknown scenario ${scenarioId}`);
    this.name = 'UnknownScenarioError';
  }
}
