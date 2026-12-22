import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compactScenario } from './compaction';
import type { BlobStore, LogStore } from './log_store';
import {
  ModelChangeOutcomeUnknownError,
  ModelChangingError,
  ScenarioBusyError,
  type LogEntry,
} from './log_types';
import {
  InjectedStoreError,
  MemoryBlobStore,
  MemoryLogStore,
  type Fault,
  type FaultPlan,
  type MemoryLogSnapshot,
} from './memory_stores';
import { changeModel } from './model_fence';
import { ScenarioReplica, type ReplicaOptions } from './scenario_replica';
import {
  counterMachine,
  foldHistory,
  genesis,
  increment,
  modelDocument,
  plain,
  type CounterState,
} from './test_support';
import { openBody } from './stored_format';

const SCENARIOS = ['s1', 's2'] as const;
type ScenarioName = (typeof SCENARIOS)[number];

type Op =
  | {
      readonly kind: 'inc';
      readonly scenario: ScenarioName;
      readonly cell: 'a' | 'b';
      readonly large: boolean;
    }
  | { readonly kind: 'read'; readonly scenario: ScenarioName }
  | { readonly kind: 'compact'; readonly scenario: ScenarioName }
  | { readonly kind: 'model' }
  /** Remembers the table as it is now, as a restore point. */
  | { readonly kind: 'mark' }
  /** Point-in-time restore to the last mark (or the start) into a new table, then redeploy. */
  | { readonly kind: 'restore' };

const scenarioArb = fc.constantFrom(...SCENARIOS);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant('inc' as const),
      scenario: scenarioArb,
      cell: fc.constantFrom('a' as const, 'b' as const),
      large: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('read' as const), scenario: scenarioArb }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('compact' as const), scenario: scenarioArb }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'model' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'mark' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'restore' as const }) },
);
const faultArb: fc.Arbitrary<Fault> = fc.oneof(
  { weight: 12, arbitrary: fc.constant('none' as const) },
  { weight: 1, arbitrary: fc.constant('fail_before' as const) },
  { weight: 1, arbitrary: fc.constant('fail_after' as const) },
  { weight: 1, arbitrary: fc.constant('lost_ack' as const) },
);

/** Errors a caller may see and retry. Anything else is a protocol violation. */
function isExpected(error: unknown): boolean {
  return (
    error instanceof InjectedStoreError ||
    error instanceof ScenarioBusyError ||
    error instanceof ModelChangingError ||
    error instanceof ModelChangeOutcomeUnknownError
  );
}

/**
 * One DynamoDB table and the deployment that uses it. A point-in-time restore creates a new
 * table and redeploys: new work goes to the new generation, with new replicas, while requests
 * already in flight finish against the old table. Blobs live in one bucket shared by all.
 */
interface Generation {
  readonly id: number;
  readonly store: MemoryLogStore;
  readonly log: LogStore;
  /** The model version the table started with (1, or the restore point's). */
  readonly startModelVersion: number;
  readonly acked: { scenario: ScenarioName; commitId: string; result: number }[];
  readonly changes: {
    epoch: number;
    frozenAt: Map<string, number>;
    observed: Map<string, number>;
  }[];
  /** Model changes whose outcome the store never let the caller learn. */
  unknownChanges: number;
  readonly replicas: ScenarioReplica<CounterState>[];
}

interface Environment {
  generation: Generation;
  readonly newGeneration: (point: MemoryLogSnapshot) => Generation;
  readonly start: MemoryLogSnapshot;
  mark: MemoryLogSnapshot | undefined;
  restores: number;
  readonly blobs: BlobStore;
  readonly options: ReplicaOptions;
  readonly violations: string[];
}

/**
 * Wraps every call so the scheduler decides when the request reaches the store and when its
 * reply comes back. Once `direct.on` is set (for the final checks) calls go straight through.
 */
function scheduled<T extends object>(target: T, s: fc.Scheduler, direct: { on: boolean }): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value: unknown = Reflect.get(object, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      const method = value as (...args: unknown[]) => Promise<unknown>;
      return async (...args: unknown[]): Promise<unknown> => {
        if (direct.on) {
          return method.apply(object, args);
        }
        await s.schedule(Promise.resolve(), `${String(property)}:send`);
        try {
          return await method.apply(object, args);
        } finally {
          await s.schedule(Promise.resolve(), `${String(property)}:reply`);
        }
      };
    },
  });
}

/**
 * What the runs exercised, summed over all of them. A property that passes without reaching
 * the dangerous paths proves nothing, so the test asserts each of these happened.
 */
const coverage = {
  acknowledged: 0,
  injectedWriteFaults: 0,
  ambiguousWrites: 0,
  replannedAfterLostRace: 0,
  blobDeltas: 0,
  modelChanges: 0,
  cancelledFreezes: 0,
  basesWritten: 0,
  callerErrors: 0,
  restores: 0,
  /** Versions the final table holds a different entry at than an earlier table did. */
  divergedVersions: 0,
  /** Browser retries with the same idempotency key. */
  idempotentRetries: 0,
  /** Retries that found their first attempt had landed, and did not commit again. */
  retriesFoundCommitted: 0,
  /** Thaws that raised the epoch, each rebasing replicas onto its model document. */
  rebasesWithModel: 0,
};

function cyclingFaults(faults: readonly Fault[], enabled: { on: boolean }): FaultPlan {
  let index = 0;
  return (point) => {
    if (!enabled.on) {
      return 'none';
    }
    const fault = faults[index % faults.length] ?? 'none';
    index += 1;
    if (fault !== 'none' && ['append', 'switchModel', 'advanceBase', 'blobPut'].includes(point)) {
      coverage.injectedWriteFaults += 1;
      if (fault !== 'fail_before') {
        coverage.ambiguousWrites += 1;
      }
    }
    return fault;
  };
}

/** Errors after which a browser retries the same request. */
function isRetryable(error: unknown): boolean {
  return (
    error instanceof InjectedStoreError ||
    error instanceof ScenarioBusyError ||
    error instanceof ModelChangingError
  );
}

/** One increment request, following a model change it meets on the way. */
async function increase(
  gen: Generation,
  replica: ScenarioReplica<CounterState>,
  op: Extract<Op, { kind: 'inc' }>,
  commitId: string,
): Promise<void> {
  let epoch = (await gen.log.modelHead()).version;
  for (let tries = 0; tries < 3; tries += 1) {
    const outcome = await replica.commit({
      epoch,
      plan: increment(op.cell, op.large ? 200 : 0),
      commitId,
    });
    if (outcome.status === 'model_changed') {
      epoch = outcome.epoch;
      continue;
    }
    if (outcome.status === 'committed') {
      gen.acked.push({ scenario: op.scenario, commitId, result: outcome.result });
    }
    return;
  }
}

async function runWorker(worker: number, ops: readonly Op[], env: Environment): Promise<void> {
  let replicas = new Map<ScenarioName, ScenarioReplica<CounterState>>();
  let replicasOf: Generation | undefined;
  /** This instance's replica for the current generation: a redeploy starts with none warm. */
  const replicaFor = (gen: Generation, scenario: ScenarioName): ScenarioReplica<CounterState> => {
    if (replicasOf !== gen) {
      replicasOf = gen;
      replicas = new Map(
        SCENARIOS.map((name) => [
          name,
          new ScenarioReplica(name, gen.log, env.blobs, counterMachine, env.options),
        ]),
      );
      gen.replicas.push(...replicas.values());
    }
    return replicas.get(scenario) as ScenarioReplica<CounterState>;
  };
  for (const [index, op] of ops.entries()) {
    // An operation runs against the table it started on, even if a restore happens meanwhile.
    const gen = env.generation;
    try {
      switch (op.kind) {
        case 'inc': {
          const commitId = `w${worker}-op${index}`;
          // The newest version the browser has seen, sent with its idempotency key.
          const seen = await replicaFor(gen, op.scenario).read((view) => view.version);
          try {
            await increase(gen, replicaFor(gen, op.scenario), op, commitId);
          } catch (error) {
            if (!isRetryable(error)) {
              throw error;
            }
            // The browser retries once with the same key, against whatever is deployed now
            // (possibly a restored table). The server looks for the key from `seen + 1` first.
            coverage.idempotentRetries += 1;
            const now = env.generation;
            const replica = replicaFor(now, op.scenario);
            if ((await replica.findCommit(commitId, seen + 1)) === undefined) {
              await increase(now, replica, op, commitId);
            } else {
              coverage.retriesFoundCommitted += 1;
            }
          }
          break;
        }
        case 'read':
          await replicaFor(gen, op.scenario).read((view) => view.version);
          break;
        case 'compact':
          await compactScenario(gen.log, env.blobs, counterMachine, op.scenario, env.options);
          break;
        case 'mark':
          env.mark = gen.store.snapshot();
          break;
        case 'restore':
          env.restores += 1;
          env.generation = env.newGeneration(env.mark ?? env.start);
          break;
        case 'model': {
          const modelKey = `models/${randomUUID()}.json`;
          const outcome = await changeModel(
            gen.log,
            {
              scenarioIds: [...SCENARIOS],
              modelKey,
              prepare: async (frozenAt, nextEpoch) => {
                await env.blobs.putIfAbsent(modelKey, modelDocument(nextEpoch));
                const observed = new Map<string, number>();
                for (const scenario of SCENARIOS) {
                  const reader = new ScenarioReplica(
                    scenario,
                    gen.log,
                    env.blobs,
                    counterMachine,
                    env.options,
                  );
                  observed.set(scenario, await reader.read((view) => view.version));
                }
                return { frozenAt: new Map(frozenAt), observed };
              },
            },
            {
              // A short lease, so writers outlive it; the margin scales with it, so some changes
              // still reach the switch after their freeze was overtaken.
              leaseMs: 100,
              switchMarginMs: 10,
              now: env.options.now ?? Date.now,
              newId: () => `model-g${gen.id}-w${worker}-op${index}`,
            },
          );
          if (outcome.status === 'changed') {
            gen.changes.push({ epoch: outcome.epoch, ...outcome.result });
          }
          break;
        }
      }
    } catch (error) {
      coverage.callerErrors += 1;
      if (error instanceof ModelChangeOutcomeUnknownError) {
        gen.unknownChanges += 1;
      }
      if (!isExpected(error)) {
        env.violations.push(`worker ${worker} op ${index} (${op.kind}): ${String(error)}`);
      }
    }
  }
}

/** The fence rules: only a thaw follows a freeze, only a thaw after a freeze raises the epoch. */
function fenceProblems(history: readonly LogEntry[]): string[] {
  const problems: string[] = [];
  let epoch = 0;
  let frozen = false;
  for (const entry of history) {
    if (entry.kind === 'genesis') {
      if (entry.version !== 1) {
        problems.push(`genesis at ${entry.version}`);
      }
      epoch = entry.epoch;
    } else if (frozen && entry.kind !== 'thaw') {
      problems.push(`${entry.kind} at ${entry.version} follows a freeze`);
    } else if (entry.kind === 'thaw') {
      if (entry.epoch < epoch || (entry.epoch > epoch && !frozen)) {
        problems.push(`thaw at ${entry.version} moves the model from ${epoch} to ${entry.epoch}`);
      }
      epoch = entry.epoch;
    } else if (entry.epoch !== epoch) {
      problems.push(
        `${entry.kind} at ${entry.version} under model ${entry.epoch}, scenario at ${epoch}`,
      );
    }
    frozen = entry.kind === 'freeze';
  }
  return problems;
}

describe('scenario log protocol under concurrency and faults', () => {
  it('keeps every invariant for any interleaving of instances and any store fault', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.array(opArb, { minLength: 1, maxLength: 6 }), { minLength: 2, maxLength: 3 }),
        fc.array(faultArb, { minLength: 1, maxLength: 40 }),
        async (s, workers, faults) => {
          const enabled = { on: false };
          const direct = { on: false };
          const plan = cyclingFaults(faults, enabled);
          const first = new MemoryLogStore({ faults: plan });
          const blobs = new MemoryBlobStore(plan);
          for (const scenario of SCENARIOS) {
            await first.append(genesis(scenario));
          }
          const clock = { now: 0 };
          const tables: MemoryLogStore[] = [];
          const generationOf = (store: MemoryLogStore): Generation => ({
            id: tables.push(store) - 1,
            store,
            log: scheduled<LogStore>(store, s, direct),
            startModelVersion: store.currentModelVersion(),
            acked: [],
            changes: [],
            unknownChanges: 0,
            replicas: [],
          });
          const env: Environment = {
            generation: generationOf(first),
            newGeneration: (point) => {
              const restored = new MemoryLogStore({ faults: plan });
              restored.restore(point);
              return generationOf(restored);
            },
            start: first.snapshot(),
            mark: undefined,
            restores: 0,
            blobs: scheduled<BlobStore>(blobs, s, direct),
            options: {
              now: () => clock.now,
              sleep: () => {
                clock.now += 10;
                return Promise.resolve();
              },
              freezeWaitMs: 20,
              maxAttempts: 6,
              inlineLimitBytes: 80,
            },
            violations: [],
          };

          enabled.on = true;
          const runs = workers.map((ops, worker) => runWorker(worker, ops, env));
          await s.waitIdle();
          await Promise.all(runs);
          enabled.on = false;
          direct.on = true;

          expect(env.violations).toEqual([]);
          // Every check runs on the table in service at the end. Commits acknowledged by an
          // earlier table after its restore point are lost, as a restore loses them.
          const gen = env.generation;
          const log = gen.store;
          for (const scenario of SCENARIOS) {
            const history = log.history(scenario);
            // 1. Contiguous versions.
            expect(history.map((entry) => entry.version)).toEqual(
              history.map((_, index) => index + 1),
            );
            // 2. The fence rules.
            expect(fenceProblems(history)).toEqual([]);
            // 3. A sequential replay applies every payload on the state it was planned on
            //    (it throws LostUpdateError otherwise).
            const reference = await foldHistory(history, blobs);
            // 4. Each request landed at most once, and each acknowledged one exactly once,
            //    with the result of the attempt that landed.
            const deltaIds = history
              .filter((entry) => entry.kind === 'delta')
              .map((entry) => entry.commitId);
            expect(new Set(deltaIds).size).toBe(deltaIds.length);
            for (const ack of gen.acked.filter((entry) => entry.scenario === scenario)) {
              expect(deltaIds.filter((id) => id === ack.commitId)).toHaveLength(1);
              expect(reference.valueAfter.get(ack.commitId)).toBe(ack.result);
            }
            // 5. Every referenced blob and model document exists, and every thaw that raises the
            //    epoch names the model document replicas rebase onto (design §13).
            for (const [index, entry] of history.entries()) {
              if (entry.blobKey !== undefined) {
                expect(blobs.has(entry.blobKey)).toBe(true);
              }
              if (entry.modelKey !== undefined) {
                expect(blobs.has(entry.modelKey)).toBe(true);
              }
              const before = history[index - 1];
              if (entry.kind === 'thaw' && before !== undefined && entry.epoch > before.epoch) {
                expect(entry.modelKey).toBeDefined();
              }
            }
            // 6. The base pointer holds the state at its version.
            const pointer = log.pointerOf(scenario);
            if (pointer !== undefined) {
              const body = await blobs.get(pointer.blobKey);
              expect(body).toBeDefined();
              expect(
                plain(counterMachine.decode(openBody('base', body as Uint8Array).body)),
              ).toEqual(reference.states.get(pointer.version));
            }
            // 7. A new replica, which starts from the base, agrees with the replay.
            const fresh = new ScenarioReplica(scenario, log, blobs, counterMachine);
            expect(await fresh.read((view) => [plain(view.state), view.epoch])).toEqual([
              plain(reference.state),
              reference.epoch,
            ]);
            // 11. Every rebase received the model document of its epoch (a missing one is
            //     recorded negated; a wrong one throws WrongModelError during the replay).
            expect(plain(reference.state).epochs.every((epoch) => epoch > 0)).toBe(true);
            // 10. The newest entry carries the current model version, so one read of the tail
            //     answers both versions a request reports (design §12).
            expect(history[history.length - 1]?.epoch).toBe(log.currentModelVersion());
          }
          coverage.acknowledged += gen.acked.length;
          coverage.modelChanges += gen.changes.length;
          coverage.restores += env.restores;
          for (const scenario of SCENARIOS) {
            const finalHistory = log.history(scenario);
            for (const earlier of tables.slice(0, -1)) {
              coverage.divergedVersions += earlier
                .history(scenario)
                .filter(
                  (entry) =>
                    finalHistory[entry.version - 1] !== undefined &&
                    finalHistory[entry.version - 1]?.commitId !== entry.commitId,
                ).length;
            }
          }
          for (const scenario of SCENARIOS) {
            const history = log.history(scenario);
            coverage.replannedAfterLostRace += history.filter((entry) => entry.attempt > 1).length;
            coverage.blobDeltas += history.filter(
              (entry) => entry.kind === 'delta' && entry.blobKey !== undefined,
            ).length;
            coverage.cancelledFreezes += history.filter(
              (entry, index) =>
                entry.kind === 'freeze' && history[index + 1]?.epoch === entry.epoch,
            ).length;
            coverage.basesWritten += log.pointerOf(scenario) === undefined ? 0 : 1;
            coverage.rebasesWithModel += history.filter(
              (entry) => entry.kind === 'thaw' && entry.modelKey !== undefined,
            ).length;
          }
          // 8. Every instance's replica converges once it catches up.
          for (const replica of gen.replicas) {
            const reference = await foldHistory(log.history(replica.scenarioId), blobs);
            expect(await replica.read((view) => plain(view.state))).toEqual(plain(reference.state));
          }
          // 9. Each model change validated exactly the state it switched on.
          // A change reported as changed happened; one reported as unknown may have. Either
          // way the fence rules above hold for every scenario.
          expect(log.currentModelVersion()).toBeGreaterThanOrEqual(
            gen.startModelVersion + gen.changes.length,
          );
          expect(log.currentModelVersion()).toBeLessThanOrEqual(
            gen.startModelVersion + gen.changes.length + gen.unknownChanges,
          );
          for (const change of gen.changes) {
            expect(change.observed).toEqual(change.frozenAt);
            for (const [scenario, version] of change.frozenAt) {
              const thaw = log.history(scenario)[version];
              expect(thaw).toMatchObject({
                kind: 'thaw',
                epoch: change.epoch,
                version: version + 1,
              });
            }
          }
        },
      ),
      // A run that never settles is a livelock: fail it with a counterexample, do not hang.
      { numRuns: 1000, timeout: 5_000 },
    );
    for (const [path, count] of Object.entries(coverage)) {
      expect(count, `the runs never exercised ${path}`).toBeGreaterThan(0);
    }
    console.info('protocol property coverage', coverage);
  }, 300_000);
});
