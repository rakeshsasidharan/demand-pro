import type pg from 'pg';
import {
  loadScenarioCube,
  loadScenarioCubeFromSnapshot,
  weekIndexByPeriod,
  type CubeTarget,
  type LoadedCube,
} from '../cube/load_from_db';
import { LruCache } from '../cube/lru';
import type { CellEdit, HoldChange, ScenarioCubeOptions } from '../cube/scenario_cube';
import { recordCatchUpRows, recordSnapshotLoad } from '../telemetry/emf_metrics';
import { catchUpCube, CubeAheadOfDatabaseError, type Queryable } from './catch_up';
import { readLatestSnapshot, requestSnapshot, writeSnapshot } from './snapshot_service';
import { LocalDiskSnapshotStore, type SnapshotStore } from './snapshot_store';

/** An instance that applied more catch-up cells than this asks for a fresh snapshot (§15.2). */
export const SNAPSHOT_REQUEST_CELLS = 100_000;
/** One marker per cube × scenario per instance per interval, however many requests ask. */
export const SNAPSHOT_REQUEST_INTERVAL_MS = 60_000;
export const DEFAULT_MAX_SCENARIOS = 2;

export interface CubeEntry {
  readonly loaded: LoadedCube;
  /** Week member id to week index, for applying catch-up rows. */
  readonly weekOfPeriod: ReadonlyMap<string, number>;
}

export type RegistryLog = (event: string, fields: Record<string, unknown>) => void;

export interface CubeRegistryOptions {
  readonly pool: pg.Pool;
  readonly store: SnapshotStore;
  /** Loaded scenarios kept per instance (LRU). Default `CUBE_MAX_SCENARIOS` or 2. */
  readonly maxScenarios?: number;
  readonly cubeOptions?: ScenarioCubeOptions;
  /** Catch-up cells that trigger a snapshot request. Default 100,000. */
  readonly snapshotRequestCells?: number;
  /**
   * Asks for a fresh snapshot. The default drops a marker in `snapshot-requests/`; local
   * development replaces it with an in-process writer, because no S3 event exists there.
   */
  readonly requestSnapshot?: (target: CubeTarget) => Promise<void>;
  readonly log?: RegistryLog;
  readonly now?: () => number;
}

export function maxScenariosFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['CUBE_MAX_SCENARIOS'];
  if (raw === undefined || raw === '') {
    return DEFAULT_MAX_SCENARIOS;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`CUBE_MAX_SCENARIOS must be a positive whole number, got "${raw}"`);
  }
  return value;
}

function keyOf(target: CubeTarget): string {
  return `${target.cubeId}:${target.scenarioId}`;
}

/**
 * The cubes one warm `api` instance holds (tech spec §6.3, §6.4, §15.2). Each is a
 * version-checked cache over PostgreSQL: it loads from the latest snapshot (or the database
 * when there is none), and before every use compares its `scenario_version` and the
 * `model_version` with the database and catches up or reloads.
 */
export class CubeRegistry {
  private readonly entries: LruCache<string, CubeEntry>;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly lastRequest = new Map<string, number>();
  private readonly options: CubeRegistryOptions;

  public constructor(options: CubeRegistryOptions) {
    this.options = options;
    this.entries = new LruCache(options.maxScenarios ?? maxScenariosFromEnv());
  }

  /** Number of loaded scenarios. */
  public get size(): number {
    return this.entries.size;
  }

  /** The cube, current as of the database state at the time of the call. */
  public acquire(target: CubeTarget): Promise<CubeEntry> {
    return this.serialised(target, () => this.refresh(target, this.options.pool));
  }

  /**
   * The cube, caught up inside an edit transaction. Call it after taking the scenario's
   * advisory lock, with the transaction's client: rows other instances committed before the
   * lock are applied, and none can commit while it is held (tech spec §6.4 step 2).
   */
  public catchUpInTransaction(target: CubeTarget, client: Queryable): Promise<CubeEntry> {
    return this.serialised(target, () => this.refresh(target, client));
  }

  /**
   * Applies the edits of a committed transaction to the held cube (tech spec §6.4 step 8) and
   * moves it to `toVersion`, but only while it is still at `fromVersion`: a request that caught
   * up from the database in between has the same values already, and a cube that was evicted
   * or reloaded is left alone. Serialised with loads and catch-ups of the same scenario. Hold
   * changes of the commit (D23) are applied with the edits.
   */
  public applyCommitted(
    target: CubeTarget,
    edits: readonly CellEdit[],
    fromVersion: number,
    toVersion: number,
    holds: readonly HoldChange[] = [],
  ): Promise<void> {
    return this.serialised(target, () => {
      const entry = this.entries.get(keyOf(target));
      if (entry !== undefined && entry.loaded.version === fromVersion) {
        try {
          entry.loaded.cube.applyEdits(edits);
          if (holds.length > 0) {
            entry.loaded.cube.applyHoldChanges(holds);
            entry.loaded.cube.holdsVersion = toVersion;
          }
          entry.loaded.cube.version = toVersion;
        } catch (error) {
          // The commit stands, so the cube must not stay half-changed: the next use reloads it.
          this.evict(target);
          this.options.log?.('cube.apply_failed', { key: keyOf(target), error: String(error) });
        }
      }
      return Promise.resolve();
    });
  }

  /** Forgets a loaded scenario, so the next use reloads it. */
  public evict(target: CubeTarget): void {
    this.entries.deleteWhere((_entry, key) => key === keyOf(target));
  }

  /**
   * Serialises work per cube × scenario: one load or catch-up at a time, so concurrent
   * requests never apply the same rows twice and share a single load.
   */
  private serialised<T>(target: CubeTarget, work: () => Promise<T>): Promise<T> {
    const key = keyOf(target);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    });
    return run;
  }

  private async refresh(target: CubeTarget, db: Queryable): Promise<CubeEntry> {
    const key = keyOf(target);
    const versions = await db.query<{ model_version: string; scenario_version: string }>(
      `SELECT m.version AS model_version, s.version AS scenario_version
         FROM model_version m JOIN scenario_version s ON s.scenario_id = $1
        WHERE m.id = 1`,
      [target.scenarioId],
    );
    const current = versions.rows[0];
    if (current === undefined) {
      throw new RangeError(`unknown scenario ${target.scenarioId}`);
    }
    const modelVersion = Number(current.model_version);
    const scenarioVersion = Number(current.scenario_version);

    let entry = this.entries.get(key);
    if (
      entry !== undefined &&
      (entry.loaded.modelVersion !== modelVersion || entry.loaded.version > scenarioVersion)
    ) {
      // A model change, or a database restored to an earlier state: rebuild.
      this.options.log?.('cube.reload', {
        key,
        cubeModelVersion: entry.loaded.modelVersion,
        modelVersion,
        cubeScenarioVersion: entry.loaded.version,
        scenarioVersion,
      });
      this.entries.deleteWhere((_value, entryKey) => entryKey === key);
      entry = undefined;
    }
    if (entry === undefined) {
      entry = await this.load(target);
    }
    if (entry.loaded.version === scenarioVersion) {
      return entry;
    }
    return this.catchUp(target, entry, db);
  }

  private async catchUp(target: CubeTarget, entry: CubeEntry, db: Queryable): Promise<CubeEntry> {
    try {
      const result = await catchUpCube(db, entry.loaded, entry.weekOfPeriod, target.scenarioId);
      if (result.applied > 0) {
        recordCatchUpRows(result.applied);
      }
      if (result.applied > (this.options.snapshotRequestCells ?? SNAPSHOT_REQUEST_CELLS)) {
        this.maybeRequestSnapshot(target);
      }
      return entry;
    } catch (error) {
      if (error instanceof CubeAheadOfDatabaseError) {
        this.evict(target);
        return this.load(target);
      }
      // A half-applied catch-up would leave the cube between two versions: drop it.
      this.evict(target);
      throw error;
    }
  }

  /** Loads from the latest usable snapshot, else from PostgreSQL, and caches the result. */
  private async load(target: CubeTarget): Promise<CubeEntry> {
    const started = (this.options.now ?? Date.now)();
    const { pool, store, cubeOptions, log } = this.options;
    let loaded: LoadedCube | undefined;
    try {
      const snapshot = await readLatestSnapshot(store, target);
      if (snapshot !== undefined) {
        loaded = await loadScenarioCubeFromSnapshot(
          pool,
          target,
          {
            modelVersion: snapshot.header.modelVersion,
            scenarioVersion: snapshot.header.scenarioVersion,
            rowIds: snapshot.header.rowIds,
            weekCount: snapshot.header.weekCount,
            values: snapshot.values,
          },
          cubeOptions,
        );
      }
    } catch (error) {
      // A missing, corrupt or unreadable snapshot is never fatal: the database has the truth.
      log?.('snapshot.unusable', { key: keyOf(target), error: String(error) });
    }
    const fromSnapshot = loaded !== undefined;
    loaded ??= await loadScenarioCube(pool, target, cubeOptions);
    const elapsed = (this.options.now ?? Date.now)() - started;
    if (fromSnapshot) {
      recordSnapshotLoad(elapsed);
    } else {
      // The next cold start should not pay for a full rebuild.
      this.maybeRequestSnapshot(target);
    }
    log?.('cube.loaded', {
      key: keyOf(target),
      source: fromSnapshot ? 'snapshot' : 'database',
      durationMs: elapsed,
      rows: loaded.structure.rowCount,
      weeks: loaded.structure.weekCount,
      measures: loaded.measures.length,
      memoryBytes: loaded.cube.memoryBytes(),
      modelVersion: loaded.modelVersion,
      scenarioVersion: loaded.version,
    });
    const entry: CubeEntry = { loaded, weekOfPeriod: weekIndexByPeriod(loaded.structure) };
    this.entries.set(keyOf(target), entry);
    return entry;
  }

  private maybeRequestSnapshot(target: CubeTarget): void {
    const key = keyOf(target);
    const now = (this.options.now ?? Date.now)();
    const last = this.lastRequest.get(key);
    if (last !== undefined && now - last < SNAPSHOT_REQUEST_INTERVAL_MS) {
      return;
    }
    this.lastRequest.set(key, now);
    const { pool, store } = this.options;
    // Local development has no S3 event to start a snapshot Lambda, so it writes in process.
    const request =
      this.options.requestSnapshot ??
      (store instanceof LocalDiskSnapshotStore
        ? async (snapshotTarget: CubeTarget) => {
            await writeSnapshot(pool, store, snapshotTarget);
          }
        : (snapshotTarget: CubeTarget) => requestSnapshot(store, snapshotTarget));
    // Fire and forget: a request that cannot be written only delays the next fast cold start.
    void request(target).catch((error: unknown) => {
      this.options.log?.('snapshot.request_failed', { key, error: String(error) });
    });
  }
}
