import type { BlobStore, LogStore } from '../event_log/log_store';
import {
  ModelChangingError,
  ScenarioBusyError,
  UnknownScenarioError,
  type LogEntry,
} from '../event_log/log_types';
import {
  ScenarioReplica,
  type CommitOutcome,
  type CommitRequest,
  type ReplicaOptions,
  type ReplicaView,
} from '../event_log/scenario_replica';
import { LruCache } from '../cube/lru';
import type {
  AttributeScenarioState,
  ScenarioCubesMachine,
  ScenarioCubesState,
  TreeScenarioState,
} from '../cube';
import {
  COMPACTION_REQUEST_CELLS,
  type CompactionRequester,
} from '../event_log/compaction_requests';
import { CellRequestError } from './errors';

export type ScenarioView = ReplicaView<ScenarioCubesState>;

/**
 * The scenarios the cell services work on: a current view for reads, and one conditional
 * append for each commit (design §5.1, §5.2).
 */
export interface ScenarioAccess {
  /** Catches the scenario up with the log, then runs `use` on it before any other work. */
  read<T>(scenarioId: string, use: (view: ScenarioView) => T): Promise<T>;
  commit<R>(
    scenarioId: string,
    request: CommitRequest<ScenarioCubesState, R>,
  ): Promise<CommitOutcome<R>>;
}

export const DEFAULT_MAX_SCENARIOS = 2;

export interface ScenarioRegistryOptions {
  /** Scenarios kept per instance (an LRU). Default `CUBE_MAX_SCENARIOS` or 2. */
  readonly maxScenarios?: number;
  readonly replica?: ReplicaOptions;
  /** Asks for a compaction when a replica runs far past its base. Without it, never. */
  readonly compaction?: CompactionRequester;
  /** Cells a replica may apply past its base before it asks. Default 100,000. */
  readonly compactionCells?: number;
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

/**
 * The replicas one warm instance holds: one per scenario, as many as `maxScenarios` (least
 * recently used first out). It replaces the snapshot-based `CubeRegistry`: a replica loads from
 * the base pointer and catches up from the log before each use, with no database involved.
 */
export class ScenarioRegistry implements ScenarioAccess {
  private readonly replicas: LruCache<string, ScenarioReplica<ScenarioCubesState>>;

  public constructor(
    private readonly log: LogStore,
    private readonly blobs: BlobStore,
    private readonly machine: ScenarioCubesMachine,
    private readonly options: ScenarioRegistryOptions = {},
  ) {
    this.replicas = new LruCache(options.maxScenarios ?? maxScenariosFromEnv());
  }

  /** Number of scenarios held. */
  public get size(): number {
    return this.replicas.size;
  }

  public async read<T>(scenarioId: string, use: (view: ScenarioView) => T): Promise<T> {
    try {
      return await this.replica(scenarioId).read((view) => {
        this.maybeCompact(scenarioId, view.state);
        return use(view);
      });
    } catch (error) {
      throw translate(scenarioId, error);
    }
  }

  /** The entry that carries `commitId`, looking from `fromVersion` on (an idempotent retry). */
  public async findCommit(
    scenarioId: string,
    commitId: string,
    fromVersion: number,
  ): Promise<LogEntry | undefined> {
    try {
      return await this.replica(scenarioId).findCommit(commitId, fromVersion);
    } catch (error) {
      throw translate(scenarioId, error);
    }
  }

  public async commit<R>(
    scenarioId: string,
    request: CommitRequest<ScenarioCubesState, R>,
  ): Promise<CommitOutcome<R>> {
    let seen: ScenarioCubesState | undefined;
    try {
      const outcome = await this.replica(scenarioId).commit({
        ...request,
        plan: (state, version) => {
          seen = state;
          return request.plan(state, version);
        },
      });
      if (seen !== undefined) {
        this.maybeCompact(scenarioId, seen);
      }
      return outcome;
    } catch (error) {
      throw translate(scenarioId, error);
    }
  }

  /** Design §5.4: a catch-up past 100k cells drops a request marker, and starts counting again. */
  private maybeCompact(scenarioId: string, state: ScenarioCubesState): void {
    const { compaction } = this.options;
    if (
      compaction !== undefined &&
      state.catchUpCells >= (this.options.compactionCells ?? COMPACTION_REQUEST_CELLS)
    ) {
      state.catchUpCells = 0;
      void compaction.request(scenarioId, 'catch_up');
    }
  }

  private replica(scenarioId: string): ScenarioReplica<ScenarioCubesState> {
    let replica = this.replicas.get(scenarioId);
    if (replica === undefined) {
      replica = new ScenarioReplica(
        scenarioId,
        this.log,
        this.blobs,
        this.machine,
        this.options.replica,
      );
      this.replicas.set(scenarioId, replica);
    }
    return replica;
  }
}

/** The protocol's errors as the cell routes report them (design §14.2: errors keep their shape). */
function translate(scenarioId: string, error: unknown): unknown {
  if (error instanceof UnknownScenarioError) {
    return new CellRequestError(404, 'not_found', `Scenario "${scenarioId}" does not exist`);
  }
  if (error instanceof ModelChangingError) {
    return new CellRequestError(
      409,
      'model_changing',
      'Another model change is in progress; try again shortly',
    );
  }
  if (error instanceof ScenarioBusyError) {
    return new CellRequestError(
      409,
      'scenario_busy',
      'The scenario is busy with other edits; try again shortly',
    );
  }
  return error;
}

/**
 * The state of a scenario on the tree model. A request with member tuples on a scenario that is
 * on the attribute model answers `409 model_changed`: the client reloads and sends row paths.
 */
export function treeStateOf(state: ScenarioCubesState): TreeScenarioState {
  if (state.kind !== 'tree') {
    throw new CellRequestError(
      409,
      'model_changed',
      'The model now uses attribute dimensions; reload the worksheet and try again',
    );
  }
  return state;
}

/**
 * The state of a scenario on the attribute model. A request with row paths on a scenario that is
 * still on the tree model answers `409 model_changed`: the client reloads and sends members.
 */
export function attributeStateOf(state: ScenarioCubesState): AttributeScenarioState {
  if (state.kind !== 'attribute') {
    throw new CellRequestError(
      409,
      'model_changed',
      'The model uses tree dimensions; reload the worksheet and try again',
    );
  }
  return state;
}
