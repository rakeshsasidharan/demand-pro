import { SimulatedCrashError, type OperationHooks } from './fault_hooks';
import { ManualClock, MemoryBlobStore, MemoryLogStore } from './memory_stores';
import { applyDelta, emptyState, serializeBase, stateDigest, type ScenarioState } from './state';
import { TransientStoreError, type Delta, type LogItem, type ProtocolContext } from './types';
import { baseKeyFor, loadDelta } from './replica';

/** What a test hook does for one operation. */
export type Fault = 'none' | 'before' | 'after';

/** Operations a fault plan applies to: the ones whose outcome the protocol must resolve. */
const FAULTY = new Set(['putLogItem', 'blob.put', 'getLogItem', 'listLogItems', 'putFence']);

export interface World {
  readonly ctx: ProtocolContext;
  readonly log: MemoryLogStore;
  readonly blobs: MemoryBlobStore;
  readonly clock: ManualClock;
  /** Called at every store operation, before and after it: a place to yield. */
  setYield(hook: (() => Promise<unknown>) | undefined): void;
  /** The next faulty operations fail as the plan says, in order; then none do. */
  setFaults(plan: readonly Fault[]): void;
  /** Dies (throws {@link SimulatedCrashError}) at the n-th store operation, counting from 1. */
  crashAt(operationNumber: number | undefined): void;
  operations(): number;
}

export function createWorld(initialModelVersion = 1): World {
  const clock = new ManualClock();
  let yieldHook: (() => Promise<unknown>) | undefined;
  let plan: Fault[] = [];
  let crashOn: number | undefined;
  let count = 0;
  let pending: Fault = 'none';
  const hooks: OperationHooks = {
    async before(operation) {
      count += 1;
      if (crashOn !== undefined && count === crashOn) {
        throw new SimulatedCrashError(operation);
      }
      await yieldHook?.();
      pending = 'none';
      if (FAULTY.has(operation)) {
        pending = plan.shift() ?? 'none';
        if (pending === 'before') {
          throw new TransientStoreError(`injected failure before ${operation}`);
        }
      }
    },
    async after(operation) {
      await yieldHook?.();
      if (FAULTY.has(operation) && pending === 'after') {
        pending = 'none';
        throw new TransientStoreError(`injected failure after ${operation}`);
      }
    },
  };
  const log = new MemoryLogStore(initialModelVersion, hooks);
  const blobs = new MemoryBlobStore(clock, hooks);
  let ids = 0;
  return {
    ctx: { log, blobs, clock, newId: () => `id${(ids += 1)}` },
    log,
    blobs,
    clock,
    setYield: (hook) => {
      yieldHook = hook;
    },
    setFaults: (faults) => {
      plan = [...faults];
    },
    crashAt: (n) => {
      crashOn = n;
      count = 0;
    },
    operations: () => count,
  };
}

/** Creates a scenario with an empty base, bypassing the hooks. */
export async function seedScenario(
  world: World,
  scenarioId: string,
  modelVersion = 1,
): Promise<void> {
  const hooks = { log: world.log.hooks, blobs: world.blobs.hooks };
  world.log.hooks = undefined;
  world.blobs.hooks = undefined;
  const text = serializeBase(0, modelVersion, emptyState());
  const key = baseKeyFor(scenarioId, 0, 'seed');
  await world.blobs.put(key, text);
  await world.log.createMeta({
    scenarioId,
    epoch: 0,
    baseVersion: 0,
    baseKey: key,
    baseModelVersion: modelVersion,
  });
  world.log.hooks = hooks.log;
  world.blobs.hooks = hooks.blobs;
}

/** Runs `action` with the hooks off, for assertions that must not be disturbed. */
export async function quietly<T>(world: World, action: () => Promise<T>): Promise<T> {
  const hooks = { log: world.log.hooks, blobs: world.blobs.hooks };
  world.log.hooks = undefined;
  world.blobs.hooks = undefined;
  try {
    return await action();
  } finally {
    world.log.hooks = hooks.log;
    world.blobs.hooks = hooks.blobs;
  }
}

/**
 * The oracle: the state after a sequential fold of entries 1..n, computed by plain code from the
 * entries and their blobs, independent of the replica implementation. `from` is the state before
 * the first entry given.
 */
export async function oracleFold(
  world: World,
  entries: readonly LogItem[],
  from: ScenarioState = emptyState(),
): Promise<ScenarioState> {
  const state: ScenarioState = { cells: new Map(from.cells), holds: new Set(from.holds) };
  for (const entry of entries) {
    if (entry.kind === 'barrier' || entry.deltaKey === undefined) {
      continue;
    }
    for (const delta of await quietly(world, () =>
      loadDelta(world.ctx, entry.deltaKey as string),
    )) {
      applyDelta(state, delta);
    }
  }
  return state;
}

export function digestOf(state: ScenarioState): string {
  return stateDigest(state);
}

/** A delta that sets cells, for tests. */
export function setCells(...cells: Array<[string, number | null]>): Delta {
  return { cells, holds: [] };
}
