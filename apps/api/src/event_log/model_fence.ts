import { randomUUID } from 'node:crypto';
import { MAX_SWITCH_ENTRIES, type LogStore } from './log_store';
import {
  CorruptLogError,
  ModelChangeOutcomeUnknownError,
  ModelChangingError,
  UnknownScenarioError,
  type LogEntry,
  type ModelChangeRecord,
} from './log_types';

/**
 * How long a freeze blocks writers if its model change never finishes: three times the worst
 * `prepare` measured at the ceiling (design §15.4).
 */
export const DEFAULT_FREEZE_LEASE_MS = 30_000;
/**
 * A change whose `prepare` ends with less than this left on its lease is cancelled instead of
 * switched: the switch would likely fail as a whole once a writer thaws an expired freeze.
 */
export const DEFAULT_SWITCH_MARGIN_MS = 2_000;
const FREEZE_ATTEMPTS = 25;
/** Looks at a switch's witness slot before reporting its outcome as unknown. */
const OUTCOME_ATTEMPTS = 5;

export interface ModelChangeOptions {
  readonly leaseMs?: number;
  /** Time that must be left on the lease after `prepare`. Default {@link DEFAULT_SWITCH_MARGIN_MS}. */
  readonly switchMarginMs?: number;
  readonly now?: () => number;
  readonly newId?: () => string;
}

/** A scenario the model change creates (a new or copied scenario), started under the new model. */
export interface NewScenario<T = unknown> {
  readonly scenarioId: string;
  /**
   * Base blob with its initial state (a copy). Empty when absent. A function is asked once
   * `prepare` is done, with its result, because `prepare` may choose to name an existing base
   * instead of writing a new one (design §15.4).
   */
  readonly blobKey?: string | ((result: T) => string | undefined);
}

export interface ModelChangeRequest<T> {
  /** Every existing scenario. All of them run under the model, so all are fenced. */
  readonly scenarioIds: readonly string[];
  readonly newScenarios?: readonly NewScenario<T>[];
  readonly user?: string;
  /**
   * The model document of the new version, written in `prepare` under a fresh key (design §13).
   * The switch records it on the head and on every thaw and genesis it writes, so a replica can
   * rebase onto the layout of any version it passes through.
   */
  readonly modelKey?: string;
  /**
   * What the change did, recorded on the new head (design §5.3). A function gets the result of
   * `prepare`, for a record that depends on it (the values a scenario copy copied).
   */
  readonly change?: ModelChangeRecord | ((result: T) => ModelChangeRecord);
  /**
   * Validates and prepares the change while every scenario is frozen at `frozenAt`. It may read
   * the scenarios (they cannot change) and write blobs, such as the model document or the base
   * of a copy. Throwing cancels the change and thaws every scenario under the old model.
   */
  readonly prepare: (frozenAt: ReadonlyMap<string, number>, nextEpoch: number) => Promise<T>;
}

export type ModelChangeOutcome<T> =
  | { readonly status: 'changed'; readonly epoch: number; readonly result: T }
  /**
   * Another change moved the model first, or a freeze expired and writers went on: nothing
   * changed. Validate again against the current model.
   */
  | { readonly status: 'conflict' };

/**
 * Runs one model change against the scenario logs (design §5). The PostgreSQL design serialised
 * edits and model changes with `FOR SHARE` / `FOR UPDATE` on `model_version`; here:
 *
 * 1. A `freeze` entry is appended to every scenario with the same conditional put edits use, so
 *    it wins or loses against them like any writer. Writers wait while a freeze holds.
 * 2. `prepare` runs on the frozen states.
 * 3. One transaction moves the model head and appends a `thaw` (or a new scenario's `genesis`)
 *    right after each freeze. It fails as a whole if any freeze was overtaken, which is how an
 *    expired lease is detected without trusting clocks for safety.
 */
export async function changeModel<T>(
  log: LogStore,
  request: ModelChangeRequest<T>,
  options: ModelChangeOptions = {},
): Promise<ModelChangeOutcome<T>> {
  const now = options.now ?? Date.now;
  const commitId = (options.newId ?? randomUUID)();
  const newScenarios = request.newScenarios ?? [];
  if (request.scenarioIds.length + newScenarios.length > MAX_SWITCH_ENTRIES) {
    throw new RangeError(
      `a model change can switch at most ${MAX_SWITCH_ENTRIES} scenarios in one transaction`,
    );
  }
  const head = await log.modelHead();
  const epoch = head.version;
  const freezeUntil = now() + (options.leaseMs ?? DEFAULT_FREEZE_LEASE_MS);
  const frozenAt = new Map<string, number>();

  try {
    for (const scenarioId of request.scenarioIds) {
      frozenAt.set(
        scenarioId,
        await freeze(log, scenarioId, epoch, commitId, freezeUntil, now, request.user),
      );
    }
  } catch (error) {
    await thawAll(log, frozenAt, epoch, commitId, now());
    if (error instanceof EpochMovedError) {
      return { status: 'conflict' };
    }
    throw error;
  }

  let result: T;
  try {
    result = await request.prepare(frozenAt, epoch + 1);
  } catch (error) {
    await thawAll(log, frozenAt, epoch, commitId, now());
    throw error;
  }
  // Safety never depends on this check (an expired freeze makes the switch fail as a whole); it
  // spares a switch that would most likely fail, and the edits it would hold meanwhile.
  if (now() > freezeUntil - (options.switchMarginMs ?? DEFAULT_SWITCH_MARGIN_MS)) {
    await thawAll(log, frozenAt, epoch, commitId, now());
    return { status: 'conflict' };
  }

  const change = typeof request.change === 'function' ? request.change(result) : request.change;
  const at = now();
  const model = request.modelKey === undefined ? {} : { modelKey: request.modelKey };
  const entries: LogEntry[] = [
    ...[...frozenAt].map(([scenarioId, version]) => ({
      ...marker(scenarioId, version + 1, commitId, epoch + 1, 'thaw', at, request.user),
      ...model,
    })),
    ...newScenarios.map((scenario) => {
      const blobKey =
        typeof scenario.blobKey === 'function' ? scenario.blobKey(result) : scenario.blobKey;
      return {
        ...marker(scenario.scenarioId, 1, commitId, epoch + 1, 'genesis', at, request.user),
        ...(blobKey === undefined ? {} : { blobKey }),
        ...model,
      };
    }),
  ];
  let switched: boolean;
  try {
    switched = await log.switchModel({
      expectedHead: epoch,
      nextHead: {
        version: epoch + 1,
        ...model,
        ...(change === undefined ? {} : { change }),
      },
      entries,
    });
  } catch {
    switched = false;
  }
  if (!switched) {
    // A failure may hide a transaction that landed, now or later (a timeout, or a retry that
    // found its own write). Thawing under the old model settles it: each thaw slot is taken by
    // the switch or by that thaw, never both, so reading one slot back tells which won.
    await thawAll(log, frozenAt, epoch, commitId, now());
    const outcome = await switchOutcome(log, epoch, entries, now);
    if (outcome === 'unknown') {
      throw new ModelChangeOutcomeUnknownError(commitId);
    }
    switched = outcome === 'landed';
  }
  return switched ? { status: 'changed', epoch: epoch + 1, result } : { status: 'conflict' };
}

/** The scenario's model epoch is past the head this change read: another change won. */
class EpochMovedError extends Error {}

async function freeze(
  log: LogStore,
  scenarioId: string,
  epoch: number,
  commitId: string,
  freezeUntil: number,
  now: () => number,
  user: string | undefined,
): Promise<number> {
  for (let attempt = 0; attempt < FREEZE_ATTEMPTS; attempt += 1) {
    const tail = await log.tail(scenarioId);
    if (tail === undefined) {
      throw new UnknownScenarioError(scenarioId);
    }
    if (tail.commitId === commitId && tail.kind === 'freeze') {
      return tail.version;
    }
    if (tail.epoch > epoch) {
      throw new EpochMovedError();
    }
    if (tail.epoch < epoch && tail.kind !== 'freeze') {
      throw new CorruptLogError(
        `scenario ${scenarioId} runs under model ${tail.epoch} but the model is at ${epoch}`,
      );
    }
    if (tail.kind === 'freeze') {
      if ((tail.freezeUntil ?? 0) > now()) {
        throw new ModelChangingError(scenarioId);
      }
      // An abandoned change: thaw it under its own model before freezing again.
      await appendQuietly(
        log,
        marker(
          scenarioId,
          tail.version + 1,
          `thaw-${tail.commitId}`,
          tail.epoch,
          'thaw',
          now(),
          user,
        ),
      );
      continue;
    }
    const entry = {
      ...marker(scenarioId, tail.version + 1, commitId, epoch, 'freeze', now(), user),
      freezeUntil,
    };
    try {
      if (await log.append(entry)) {
        return entry.version;
      }
    } catch {
      // Unknown outcome: the next look at the tail shows whether this freeze landed.
    }
  }
  throw new ModelChangingError(scenarioId);
}

/** Thaws every scenario this change froze, under the old model, where no one else has. */
async function thawAll(
  log: LogStore,
  frozenAt: ReadonlyMap<string, number>,
  epoch: number,
  commitId: string,
  at: number,
): Promise<void> {
  for (const [scenarioId, version] of frozenAt) {
    await appendQuietly(
      log,
      marker(scenarioId, version + 1, `thaw-${commitId}`, epoch, 'thaw', at, undefined),
    );
  }
}

/**
 * Best effort: a failed thaw is finished by the first writer after the lease expires, so a
 * cancelled change never leaves a scenario blocked for longer than the lease.
 */
async function appendQuietly(log: LogStore, entry: LogEntry): Promise<void> {
  try {
    await log.append(entry);
  } catch {
    // See above: an expired freeze is thawed by the next writer.
  }
}

/**
 * Whether a switch that reported a failure landed. The witness is a thaw slot: the switch writes
 * it atomically with the head, and if it is still empty a thaw under the old model is put there
 * first, so a switch still in flight can no longer land. Only a change with no existing scenario
 * (the very first one) has no thaw slot; its first genesis slot and the head stand in.
 */
async function switchOutcome(
  log: LogStore,
  epoch: number,
  entries: readonly LogEntry[],
  now: () => number,
): Promise<'landed' | 'not_landed' | 'unknown'> {
  const witness = entries.find((entry) => entry.kind === 'thaw') ?? entries[0];
  for (let attempt = 0; attempt < OUTCOME_ATTEMPTS; attempt += 1) {
    try {
      if (witness === undefined) {
        return (await log.modelHead()).version === epoch + 1 ? 'landed' : 'not_landed';
      }
      const written = await log.get(witness.scenarioId, witness.version);
      if (written !== undefined) {
        return written.commitId === witness.commitId ? 'landed' : 'not_landed';
      }
      if (witness.kind !== 'thaw') {
        return 'not_landed';
      }
      await appendQuietly(
        log,
        marker(
          witness.scenarioId,
          witness.version,
          `thaw-${witness.commitId}`,
          epoch,
          'thaw',
          now(),
          undefined,
        ),
      );
    } catch {
      // The store failed again: look once more.
    }
  }
  return 'unknown';
}

function marker(
  scenarioId: string,
  version: number,
  commitId: string,
  epoch: number,
  kind: 'freeze' | 'thaw' | 'genesis',
  at: number,
  user: string | undefined,
): LogEntry {
  return {
    scenarioId,
    version,
    commitId,
    attempt: 1,
    epoch,
    kind,
    at,
    ...(user === undefined ? {} : { user }),
  };
}
