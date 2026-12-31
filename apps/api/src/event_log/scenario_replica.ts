import { randomUUID } from 'node:crypto';
import { baseBlobKey, deltaBlobKey, type BlobStore, type LogStore } from './log_store';
import { ENTRY_FORMAT_POLICY, openBody, sealBody, type FormatPolicy } from './stored_format';
import {
  CorruptLogError,
  ModelChangingError,
  ScenarioBusyError,
  UnknownScenarioError,
  type LogEntry,
} from './log_types';

/**
 * How a scenario's state is built from the log. The protocol never looks inside a state or a
 * payload: in the app the state is the in-memory cube of every cube of the scenario, and a
 * payload is the encoded changed cells and holds of one commit.
 */
export interface StateMachine<S> {
  /** The state of a new, empty scenario, laid out on `model` (its model document) when given. */
  empty(model: Uint8Array | undefined): S;
  /**
   * Decodes a base. A base carries its own layout (row, week and measure ids), so it needs no
   * model; with `model` (a copied scenario's genesis) the state is laid out on that model.
   */
  decode(body: Uint8Array, model?: Uint8Array): S;
  encode(state: S): Uint8Array;
  /** Applies a delta payload to the state in place. */
  apply(state: S, payload: Uint8Array): void;
  /**
   * Moves a state to a new model epoch: remaps rows, weeks and measures by their stable ids onto
   * the layout of `model`, the new epoch's model document (design §13). Rows the new model drops
   * must hold no values; the D16 guards ensure it before the switch.
   */
  rebase(state: S, model: Uint8Array | undefined, fromEpoch: number, toEpoch: number): S;
}

export interface ReplicaOptions {
  /** Payloads above this size go to a blob; smaller ones stay in the entry. Default 64 KiB. */
  readonly inlineLimitBytes?: number;
  /** Races a commit may lose before it gives up with `ScenarioBusyError`. Default 25. */
  readonly maxAttempts?: number;
  /** How long a commit waits for a model change to finish. Default 5 s. */
  readonly freezeWaitMs?: number;
  /** Entries fetched per round trip while catching up. Default 100. */
  readonly pageSize?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newId?: () => string;
  /** Formats the replica reads from bases. Default: the current release's. */
  readonly formats?: FormatPolicy;
  /** Formats the replica reads from log entry bodies. Default: `ENTRY_FORMAT_POLICY`. */
  readonly entryFormats?: FormatPolicy;
}

/** DynamoDB items hold 400 KB; a payload past this is written to a blob instead. */
export const DEFAULT_INLINE_LIMIT_BYTES = 64 * 1024;
export const DEFAULT_MAX_ATTEMPTS = 25;
export const DEFAULT_FREEZE_WAIT_MS = 5_000;
export const CATCH_UP_PAGE_ENTRIES = 100;

/**
 * What a planner decided and the reply. A plan carries at most one of:
 * - `payload`: a delta that changes some cells (the usual commit);
 * - `base`: the encoded state that replaces the whole scenario (a large import, design §5.5).
 *
 * A plan with neither changes nothing.
 */
export interface Plan<R> {
  readonly payload?: Uint8Array;
  /**
   * The format the `payload` is sealed with; default `WRITE_FORMAT`. A delta that carries change
   * summaries is sealed in `DELTA_SUMMARY_FORMAT` (`deltaWriteFormat`).
   */
  readonly format?: number;
  /** The state as `machine.encode` writes it. It is committed as a `base` entry with its own blob. */
  readonly base?: Uint8Array;
  readonly result: R;
}

/**
 * Computes a commit on the current state, which it must only read. It runs again after a lost
 * race, on the state that now includes the winner's entry, which is what makes the expected
 * value check of an edit safe without a lock.
 */
export type Planner<S, R> = (state: S, version: number) => Plan<R>;

export interface CommitRequest<S, R> {
  /** The model version the caller validated the request against. */
  readonly epoch: number;
  readonly plan: Planner<S, R>;
  /** Idempotency key of the request. Generated when absent. */
  readonly commitId?: string;
  readonly user?: string;
}

export type CommitOutcome<R> =
  | { readonly status: 'committed'; readonly version: number; readonly result: R }
  | { readonly status: 'unchanged'; readonly version: number; readonly result: R }
  /** The scenario runs under another model version: reload the model and validate again. */
  | { readonly status: 'model_changed'; readonly epoch: number };

export interface ReplicaView<S> {
  readonly state: S;
  readonly version: number;
  readonly epoch: number;
}

/** Full jitter, capped at 200 ms: concurrent losers spread out instead of colliding again. */
export function backoffMs(attempt: number): number {
  return Math.random() * Math.min(200, 5 * 2 ** attempt);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The first entry a catch-up needed has expired: a newer base covers it. */
class LogGapError extends Error {
  public constructor(scenarioId: string, version: number) {
    super(`scenario ${scenarioId} has no entry ${version}`);
    this.name = 'LogGapError';
  }
}

/**
 * One instance's copy of a scenario: a cache over the log that is checked before every use.
 * It loads from the base pointer, applies the entries after it, and before each read or commit
 * applies whatever other instances appended since. Work on one replica is serialised, so a
 * catch-up and a commit never interleave inside an instance; across instances the conditional
 * put on the next version decides.
 */
export class ScenarioReplica<S> {
  private state: S | undefined;
  private version = 0;
  private epoch = 0;
  private loaded = false;
  /** Whether the last applied entry is a freeze, when known (a base does not record it). */
  private frozen = false;
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(
    public readonly scenarioId: string,
    private readonly log: LogStore,
    private readonly blobs: BlobStore,
    private readonly machine: StateMachine<S>,
    private readonly options: ReplicaOptions = {},
  ) {}

  /** Catches up with the log, then runs `use` on the current state before any other work. */
  public read<T>(use: (view: ReplicaView<S>) => T): Promise<T> {
    return this.serialised(async () => {
      await this.sync();
      return use(this.view());
    });
  }

  /**
   * Commits one change. Catches up, plans on the current state, and appends the next version
   * with a conditional put. A lost race catches up and plans again; an outcome the store could
   * not report is resolved by looking for the request's commit id, so a request is applied at
   * most once however its writes fail.
   */
  public commit<R>(request: CommitRequest<S, R>): Promise<CommitOutcome<R>> {
    return this.serialised(() => this.commitNow(request));
  }

  /** The entry a request wrote at or after `fromVersion`, for idempotent retries across processes. */
  public async findCommit(commitId: string, fromVersion: number): Promise<LogEntry | undefined> {
    const tail = await this.log.tail(this.scenarioId);
    if (tail === undefined) {
      throw new UnknownScenarioError(this.scenarioId);
    }
    const pageSize = this.options.pageSize ?? CATCH_UP_PAGE_ENTRIES;
    for (let from = Math.max(1, fromVersion); from <= tail.version; from += pageSize) {
      const page = await this.log.range(
        this.scenarioId,
        from,
        Math.min(tail.version, from + pageSize - 1),
      );
      const found = page.find((entry) => entry.commitId === commitId);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  private async commitNow<R>(request: CommitRequest<S, R>): Promise<CommitOutcome<R>> {
    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleep ?? defaultSleep;
    const maxAttempts = this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const freezeWaitMs = this.options.freezeWaitMs ?? DEFAULT_FREEZE_WAIT_MS;
    const commitId = request.commitId ?? (this.options.newId ?? randomUUID)();
    const results = new Map<number, R>();
    /** Versions an attempt of this request may have been written at, still unresolved. */
    const pending: number[] = [];
    let attempt = 0;
    let lostRaces = 0;
    let failedWrites = 0;
    let lastWriteError: unknown;
    let thawTries = 0;
    let waits = 0;
    let waitStarted: number | undefined;

    for (;;) {
      const tail = await this.sync();
      // Before giving up for any reason, find out whether an earlier attempt landed after all.
      const landed = await this.resolvePending(pending, commitId, tail.version);
      if (landed !== undefined) {
        return {
          status: 'committed',
          version: landed.version,
          result: results.get(landed.attempt) as R,
        };
      }
      if (lostRaces >= maxAttempts) {
        throw new ScenarioBusyError(this.scenarioId, lostRaces);
      }
      if (failedWrites >= maxAttempts) {
        // The store keeps failing. A write still in flight may land later, as a commit whose
        // acknowledgement was lost can in PostgreSQL; the caller retries with the same id.
        throw lastWriteError;
      }
      if (tail.kind === 'freeze') {
        if ((tail.freezeUntil ?? 0) > now()) {
          waitStarted ??= now();
          if (now() - waitStarted >= freezeWaitMs) {
            throw new ModelChangingError(this.scenarioId);
          }
          waits += 1;
          await sleep(backoffMs(waits));
          continue;
        }
        thawTries += 1;
        if (thawTries > maxAttempts) {
          throw new ModelChangingError(this.scenarioId);
        }
        await this.thawAbandoned(tail, now());
        continue;
      }
      if (this.epoch !== request.epoch) {
        return { status: 'model_changed', epoch: this.epoch };
      }

      attempt += 1;
      const plan = request.plan(this.requireState(), this.version);
      results.set(attempt, plan.result);
      if (plan.payload !== undefined && plan.base !== undefined) {
        throw new RangeError('a plan commits a delta or a base, not both');
      }
      const body = plan.base ?? plan.payload;
      if (body === undefined) {
        return { status: 'unchanged', version: this.version, result: plan.result };
      }
      const next = this.version + 1;
      const entry =
        plan.base === undefined
          ? await this.deltaEntry(request, commitId, attempt, next, body, now(), plan.format)
          : await this.baseEntry(request, commitId, attempt, next, body, now());
      let outcome: 'won' | 'lost' | 'unknown';
      try {
        outcome = (await this.log.append(entry)) ? 'won' : 'lost';
      } catch (error) {
        // The put may or may not have landed, now or later: the commit id tells.
        outcome = 'unknown';
        failedWrites += 1;
        lastWriteError = error;
      }
      if (outcome === 'won') {
        this.applyOrInvalidate(entry, body);
        return { status: 'committed', version: next, result: plan.result };
      }
      // A "lost" race can be this request's own write (an SDK retry of a put that landed).
      pending.push(next);
      if (outcome === 'lost') {
        lostRaces += 1;
      }
      await sleep(backoffMs(lostRaces + failedWrites));
    }
  }

  /** The entry of this request among `pending` versions the log has reached, if any. */
  private async resolvePending(
    pending: number[],
    commitId: string,
    tailVersion: number,
  ): Promise<LogEntry | undefined> {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const version = pending[index] as number;
      if (version > tailVersion) {
        continue;
      }
      const entry = await this.log.get(this.scenarioId, version);
      if (entry?.commitId === commitId) {
        return entry;
      }
      // Taken by another writer: this request can never land there any more.
      pending.splice(index, 1);
    }
    return undefined;
  }

  private async deltaEntry<R>(
    request: CommitRequest<S, R>,
    commitId: string,
    attempt: number,
    version: number,
    payload: Uint8Array,
    at: number,
    format?: number,
  ): Promise<LogEntry> {
    const base = {
      scenarioId: this.scenarioId,
      version,
      commitId,
      attempt,
      epoch: this.epoch,
      kind: 'delta' as const,
      at,
      ...(request.user === undefined ? {} : { user: request.user }),
    };
    // What is stored carries its format number: inline in the entry or in the blob.
    const stored = sealBody(payload, format);
    if (stored.byteLength <= (this.options.inlineLimitBytes ?? DEFAULT_INLINE_LIMIT_BYTES)) {
      return { ...base, payload: stored };
    }
    // Written before the entry, so a reader never meets an entry whose blob is missing. A crash
    // in between leaves an unreferenced blob, which garbage collection removes. The key is new
    // for every attempt, so "already there" can only be this attempt's own earlier write.
    const blobKey = deltaBlobKey(this.scenarioId, version, (this.options.newId ?? randomUUID)());
    await this.blobs.putIfAbsent(blobKey, stored);
    return { ...base, blobKey };
  }

  /**
   * The `base` entry that replaces the state with `body`. The blob is written first, under a key
   * no other write has used, so a reader never meets an entry whose blob is missing; a lost
   * race leaves an unreferenced blob for garbage collection (design §7.2).
   */
  private async baseEntry<R>(
    request: CommitRequest<S, R>,
    commitId: string,
    attempt: number,
    version: number,
    body: Uint8Array,
    at: number,
  ): Promise<LogEntry> {
    const blobKey = baseBlobKey(
      this.scenarioId,
      this.epoch,
      version,
      (this.options.newId ?? randomUUID)(),
    );
    await this.blobs.putIfAbsent(blobKey, sealBody(body));
    return {
      scenarioId: this.scenarioId,
      version,
      commitId,
      attempt,
      epoch: this.epoch,
      kind: 'base',
      at,
      blobKey,
      ...(request.user === undefined ? {} : { user: request.user }),
    };
  }

  /** Ends a freeze whose model change was abandoned: the scenario stays under the old model. */
  private async thawAbandoned(freeze: LogEntry, at: number): Promise<void> {
    try {
      await this.log.append({
        scenarioId: this.scenarioId,
        version: freeze.version + 1,
        commitId: `thaw-${freeze.commitId}`,
        attempt: 1,
        epoch: freeze.epoch,
        kind: 'thaw',
        at,
      });
    } catch {
      // Another writer may have thawed it, or the store failed: the next catch-up shows which.
    }
  }

  private async sync(): Promise<LogEntry> {
    const tail = await this.log.tail(this.scenarioId);
    if (tail === undefined) {
      throw new UnknownScenarioError(this.scenarioId);
    }
    if (!this.loaded || tail.version < this.version) {
      // Not loaded yet, or the log is behind the cache (a restore): start again.
      await this.load();
    }
    try {
      await this.catchUpTo(tail.version);
    } catch (error) {
      if (!(error instanceof LogGapError)) {
        throw error;
      }
      // Entries expired while this replica was behind: a newer base covers them.
      await this.load();
      try {
        await this.catchUpTo(tail.version);
      } catch (retryError) {
        this.invalidate();
        if (retryError instanceof LogGapError) {
          throw new CorruptLogError(retryError.message);
        }
        throw retryError;
      }
    }
    return tail;
  }

  private async load(): Promise<void> {
    this.invalidate();
    const pointer = await this.log.basePointer(this.scenarioId);
    if (pointer !== undefined) {
      const body = await this.blobs.get(pointer.blobKey);
      if (body === undefined) {
        throw new CorruptLogError(
          `base blob ${pointer.blobKey} of scenario ${this.scenarioId} is missing`,
        );
      }
      this.state = this.machine.decode(
        openBody(
          `base ${pointer.blobKey} of scenario ${this.scenarioId}`,
          body,
          this.options.formats,
        ).body,
      );
      this.version = pointer.version;
      this.epoch = pointer.epoch;
    }
    this.loaded = true;
  }

  /**
   * Applies entries up to `target`. Each page and its blobs are fetched before anything is
   * applied, so a failed read leaves the replica whole at its previous version.
   */
  private async catchUpTo(target: number): Promise<void> {
    const pageSize = this.options.pageSize ?? CATCH_UP_PAGE_ENTRIES;
    while (this.version < target) {
      const from = this.version + 1;
      const page = await this.log.range(
        this.scenarioId,
        from,
        Math.min(target, from + pageSize - 1),
      );
      if (page[0]?.version !== from) {
        throw new LogGapError(this.scenarioId, from);
      }
      const fetched = await Promise.all(
        page.map(async (entry) => ({
          body: await this.bodyOf(entry),
          model: await this.modelOf(entry),
        })),
      );
      page.forEach((entry, index) => {
        if (entry.version !== this.version + 1) {
          this.invalidate();
          throw new CorruptLogError(
            `scenario ${this.scenarioId} jumps from version ${this.version} to ${entry.version}`,
          );
        }
        const { body, model } = fetched[index] ?? {};
        this.applyOrInvalidate(entry, body, model);
      });
    }
  }

  private async bodyOf(entry: LogEntry): Promise<Uint8Array | undefined> {
    const what = `${entry.blobKey === undefined ? 'payload' : `blob ${entry.blobKey}`} of scenario ${this.scenarioId} version ${String(entry.version)}`;
    if (entry.blobKey === undefined) {
      return entry.payload === undefined
        ? undefined
        : openBody(what, entry.payload, this.entryFormats()).body;
    }
    const body = await this.blobs.get(entry.blobKey);
    if (body === undefined) {
      throw new CorruptLogError(
        `blob ${entry.blobKey} of scenario ${this.scenarioId} version ${entry.version} is missing`,
      );
    }
    return openBody(what, body, this.entryFormats()).body;
  }

  private entryFormats(): FormatPolicy {
    return this.options.entryFormats ?? this.options.formats ?? ENTRY_FORMAT_POLICY;
  }

  /** The model document a genesis or an epoch-raising thaw names, fetched like any blob. */
  private async modelOf(entry: LogEntry): Promise<Uint8Array | undefined> {
    if (entry.modelKey === undefined) {
      return undefined;
    }
    const model = await this.blobs.get(entry.modelKey);
    if (model === undefined) {
      throw new CorruptLogError(
        `model document ${entry.modelKey} of scenario ${this.scenarioId} version ${entry.version} is missing`,
      );
    }
    return model;
  }

  /** Applies one entry. A failure part way would leave the state between versions: drop it. */
  private applyOrInvalidate(
    entry: LogEntry,
    body: Uint8Array | undefined,
    model?: Uint8Array,
  ): void {
    try {
      this.apply(entry, body, model);
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }

  private apply(entry: LogEntry, body: Uint8Array | undefined, model?: Uint8Array): void {
    if (this.frozen && entry.kind !== 'thaw') {
      throw this.corrupt(entry, 'follows a freeze but is not a thaw');
    }
    switch (entry.kind) {
      case 'genesis':
        if (entry.version !== 1) {
          throw this.corrupt(entry, 'is a genesis entry after version 1');
        }
        this.state =
          body === undefined ? this.machine.empty(model) : this.machine.decode(body, model);
        this.epoch = entry.epoch;
        break;
      case 'delta':
        this.requireEpoch(entry);
        if (body === undefined) {
          throw this.corrupt(entry, 'is a delta without a payload');
        }
        this.machine.apply(this.requireState(entry), body);
        break;
      case 'base':
        this.requireEpoch(entry);
        this.requireState(entry);
        if (body === undefined) {
          throw this.corrupt(entry, 'is a base without a blob');
        }
        this.state = this.machine.decode(body);
        break;
      case 'freeze':
        this.requireEpoch(entry);
        this.requireState(entry);
        break;
      case 'thaw': {
        const state = this.requireState(entry);
        if (entry.epoch < this.epoch) {
          throw this.corrupt(entry, `moves the model back from ${this.epoch} to ${entry.epoch}`);
        }
        if (entry.epoch > this.epoch) {
          this.state = this.machine.rebase(state, model, this.epoch, entry.epoch);
          this.epoch = entry.epoch;
        }
        break;
      }
    }
    this.frozen = entry.kind === 'freeze';
    this.version = entry.version;
  }

  private requireState(entry?: LogEntry): S {
    if (this.state === undefined) {
      throw entry === undefined
        ? new CorruptLogError(`scenario ${this.scenarioId} has no state`)
        : this.corrupt(entry, 'comes before the genesis entry');
    }
    return this.state;
  }

  private requireEpoch(entry: LogEntry): void {
    if (entry.epoch !== this.epoch) {
      throw this.corrupt(
        entry,
        `was written under model ${entry.epoch} but the scenario is at ${this.epoch}`,
      );
    }
  }

  private corrupt(entry: LogEntry, problem: string): CorruptLogError {
    return new CorruptLogError(
      `entry ${entry.version} (${entry.kind}) of scenario ${this.scenarioId} ${problem}`,
    );
  }

  private invalidate(): void {
    this.state = undefined;
    this.version = 0;
    this.epoch = 0;
    this.loaded = false;
    this.frozen = false;
  }

  private view(): ReplicaView<S> {
    return { state: this.requireState(), version: this.version, epoch: this.epoch };
  }

  /** One read or commit at a time per replica; a failure does not block the next one. */
  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
