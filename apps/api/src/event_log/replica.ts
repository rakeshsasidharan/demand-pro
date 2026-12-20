import { applyDelta, cloneState, parseBase, type ScenarioState } from './state';
import {
  ProtocolViolationError,
  retryTransient,
  type Delta,
  type LogItem,
  type ProtocolContext,
} from './types';

/** Entries read per `Query` while catching up. */
export const CATCH_UP_PAGE = 500;

/** One instance's copy of a scenario: its state at `version`, folded from the base and the log. */
export class Replica {
  public constructor(
    public readonly scenarioId: string,
    public version: number,
    public modelVersion: number,
    public epoch: number,
    /** The commit id of the entry at `version`; undefined at a base. Detects a restored log. */
    public tipCommitId: string | undefined,
    public state: ScenarioState,
  ) {}

  public snapshot(): { version: number; modelVersion: number; state: ScenarioState } {
    return {
      version: this.version,
      modelVersion: this.modelVersion,
      state: cloneState(this.state),
    };
  }
}

/** The key of an entry's delta blob. Unique per attempt, so a blob is never written twice. */
export function deltaKeyFor(scenarioId: string, commitId: string): string {
  return `deltas/${scenarioId}/${commitId}`;
}

export function baseKeyFor(scenarioId: string, version: number, digest: string): string {
  return `bases/${scenarioId}/${version}-${digest}`;
}

/** Loads a delta blob, with the parts of an import. */
export async function loadDelta(ctx: ProtocolContext, key: string): Promise<Delta[]> {
  const head = JSON.parse(await retryTransient(() => ctx.blobs.get(key))) as Delta;
  const deltas: Delta[] = [head];
  for (const part of head.parts ?? []) {
    deltas.push(JSON.parse(await retryTransient(() => ctx.blobs.get(part))) as Delta);
  }
  return deltas;
}

/** Starts a replica from the scenario's base pointer. Throws when the scenario does not exist. */
export async function loadReplica(ctx: ProtocolContext, scenarioId: string): Promise<Replica> {
  const meta = await retryTransient(() => ctx.log.getMeta(scenarioId));
  if (meta === undefined) {
    throw new ProtocolViolationError(`scenario ${scenarioId} has no META item`);
  }
  const { state } = parseBase(await retryTransient(() => ctx.blobs.get(meta.baseKey)));
  return new Replica(
    scenarioId,
    meta.baseVersion,
    meta.baseModelVersion,
    meta.epoch,
    undefined,
    state,
  );
}

/**
 * Folds one entry into the replica. The entry must be the next version, and must have been
 * computed against the replica's model version (a barrier installs the next one). Both follow
 * from the log being ordered; a failure here means the log itself is wrong.
 */
export async function applyEntry(
  ctx: ProtocolContext,
  replica: Replica,
  item: LogItem,
): Promise<void> {
  if (item.version !== replica.version + 1) {
    throw new ProtocolViolationError(
      `scenario ${replica.scenarioId}: expected version ${replica.version + 1}, found ${item.version}`,
    );
  }
  if (item.kind === 'barrier') {
    if (item.modelVersion <= replica.modelVersion) {
      throw new ProtocolViolationError(
        `scenario ${replica.scenarioId}: barrier ${item.modelVersion} does not advance model ${replica.modelVersion}`,
      );
    }
    replica.modelVersion = item.modelVersion;
  } else {
    if (item.modelVersion !== replica.modelVersion) {
      throw new ProtocolViolationError(
        `scenario ${replica.scenarioId}: version ${item.version} was computed against model ${item.modelVersion}, the log is at ${replica.modelVersion}`,
      );
    }
    if (item.deltaKey === undefined) {
      throw new ProtocolViolationError(
        `scenario ${replica.scenarioId}: entry ${item.version} has no delta`,
      );
    }
    for (const delta of await loadDelta(ctx, item.deltaKey)) {
      applyDelta(replica.state, delta);
    }
  }
  replica.version = item.version;
  replica.tipCommitId = item.commitId;
}

/**
 * Brings a replica up to the head of the log. It reloads from the base instead when it cannot
 * be caught up: its epoch is old (a restore), the base has moved past it (the entries between
 * may be deleted), or the log no longer holds its tip (the log was restored to an earlier time).
 * Returns the number of entries applied, or -1 when it reloaded.
 */
export async function catchUp(ctx: ProtocolContext, replica: Replica): Promise<number> {
  const meta = await retryTransient(() => ctx.log.getMeta(replica.scenarioId));
  if (meta === undefined) {
    throw new ProtocolViolationError(`scenario ${replica.scenarioId} has no META item`);
  }
  let stale = meta.epoch !== replica.epoch || meta.baseVersion > replica.version;
  if (!stale && replica.tipCommitId !== undefined) {
    const tip = await retryTransient(() => ctx.log.getLogItem(replica.scenarioId, replica.version));
    stale =
      tip === undefined ? replica.version > meta.baseVersion : tip.commitId !== replica.tipCommitId;
  }
  if (stale) {
    const fresh = await loadReplica(ctx, replica.scenarioId);
    replica.version = fresh.version;
    replica.modelVersion = fresh.modelVersion;
    replica.epoch = fresh.epoch;
    replica.tipCommitId = undefined;
    replica.state = fresh.state;
  }
  let applied = 0;
  for (;;) {
    const page = await retryTransient(() =>
      ctx.log.listLogItems(replica.scenarioId, replica.version, CATCH_UP_PAGE),
    );
    if (page.length === 0) {
      return stale ? -1 : applied;
    }
    for (const item of page) {
      await applyEntry(ctx, replica, item);
      applied += 1;
    }
  }
}
