import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compactScenario } from './compaction';
import { baseBlobKey } from './log_store';
import { CorruptLogError, ModelChangingError, ScenarioBusyError, type LogEntry } from './log_types';
import { MemoryBlobStore, MemoryLogStore } from './memory_stores';
import { changeModel } from './model_fence';
import { ScenarioReplica } from './scenario_replica';
import {
  cellCountSource,
  cellMachine,
  cellModelDocument,
  editCells,
  encodeJson,
  recount,
  type CellEdit,
  type CellState,
} from './test_support';
import { countEffects, countsAt, frozenCounts, ValueCounts } from './value_counts';
import { sealBody } from './stored_format';

const MODEL_1 = 'models/v1.json';

async function fixture(
  scenarioIds: readonly string[] = ['s1'],
  intersections: readonly string[] = ['i1', 'i2', 'i3'],
): Promise<{ log: MemoryLogStore; blobs: MemoryBlobStore }> {
  const log = new MemoryLogStore();
  const blobs = new MemoryBlobStore();
  await blobs.putIfAbsent(MODEL_1, cellModelDocument(1, intersections));
  for (const scenarioId of scenarioIds) {
    await log.append(genesisOn(scenarioId, MODEL_1));
  }
  return { log, blobs };
}

function genesisOn(scenarioId: string, modelKey: string, blobKey?: string): LogEntry {
  return {
    scenarioId,
    version: 1,
    commitId: `genesis-${scenarioId}`,
    attempt: 1,
    epoch: 1,
    kind: 'genesis',
    at: 0,
    modelKey,
    ...(blobKey === undefined ? {} : { blobKey }),
  };
}

function replicaOf(
  log: MemoryLogStore,
  blobs: MemoryBlobStore,
  scenarioId = 's1',
): ScenarioReplica<CellState> {
  return new ScenarioReplica(scenarioId, log, blobs, cellMachine, {
    sleep: () => Promise.resolve(),
    freezeWaitMs: 2_000,
  });
}

function set(measureId: string, intersectionId: string, week: string, value: number | null) {
  return { measureId, intersectionId, week, value };
}

async function edit(
  replica: ScenarioReplica<CellState>,
  edits: readonly CellEdit[],
  epoch = 1,
): Promise<void> {
  const outcome = await replica.commit({ epoch, plan: editCells(edits) });
  expect(outcome.status).not.toBe('model_changed');
}

async function tailVersion(log: MemoryLogStore, scenarioId: string): Promise<number> {
  return (await log.tail(scenarioId))?.version ?? 0;
}

async function truthAt(
  log: MemoryLogStore,
  blobs: MemoryBlobStore,
  scenarioId: string,
): Promise<ValueCounts> {
  return replicaOf(log, blobs, scenarioId).read((view) => recount(view.state));
}

describe('countEffects', () => {
  it('counts cells that gain or lose a value, and nets out the rest', () => {
    const effects = countEffects([
      { measureId: 'm1', intersectionId: 'i1', before: null, after: 4 },
      { measureId: 'm1', intersectionId: 'i1', before: null, after: 5 },
      { measureId: 'm1', intersectionId: 'i1', before: 3, after: null },
      { measureId: 'm1', intersectionId: 'i2', before: 1, after: 2 },
      { measureId: 'm2', intersectionId: 'i2', before: Number.NaN, after: 0 },
      { measureId: 'm2', intersectionId: 'i3', before: 7, after: Number.NaN },
      { measureId: 'm2', intersectionId: 'i3', before: null, after: 1 },
    ]);
    expect(effects).toEqual([
      { measureId: 'm1', intersectionId: 'i1', delta: 1 },
      { measureId: 'm2', intersectionId: 'i2', delta: 1 },
    ]);
  });

  it('treats zero as a value', () => {
    expect(countEffects([{ measureId: 'm', intersectionId: 'i', before: null, after: 0 }])).toEqual(
      [{ measureId: 'm', intersectionId: 'i', delta: 1 }],
    );
  });
});

describe('ValueCounts', () => {
  it('sums per measure, over all or some intersections, and drops counts that reach zero', () => {
    const counts = ValueCounts.from([
      ['m1', 'i1', 2],
      ['m1', 'i2', 3],
      ['m2', 'i2', 1],
    ]);
    counts.add('m2', 'i2', -1);
    expect(counts.totals()).toEqual(new Map([['m1', 5]]));
    expect(counts.totalsWhere((id) => id === 'i2')).toEqual(new Map([['m1', 3]]));
    expect(counts.rows()).toEqual([
      ['m1', 'i1', 2],
      ['m1', 'i2', 3],
    ]);
  });

  it('refuses a count below zero: the recorded effects disagree with the values', () => {
    const counts = ValueCounts.from([['m1', 'i1', 1]]);
    expect(() => {
      counts.add('m1', 'i1', -2);
    }).toThrow(CorruptLogError);
  });

  it('adds the counts of several scenarios', () => {
    const total = ValueCounts.from([['m1', 'i1', 1]]);
    total.addAll(
      ValueCounts.from([
        ['m1', 'i1', 2],
        ['m2', 'i3', 4],
      ]),
    );
    expect(total.rows()).toEqual([
      ['m1', 'i1', 3],
      ['m2', 'i3', 4],
    ]);
  });
});

describe('countsAt: the counts of a scenario, read from the log alone', () => {
  it('sums the effects of the deltas when there is no base', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs);
    await edit(replica, [set('m1', 'i1', 'w1', 1), set('m1', 'i1', 'w2', 2)]);
    await edit(replica, [set('m1', 'i1', 'w1', 5), set('m2', 'i2', 'w1', 0)]);
    await edit(replica, [set('m1', 'i1', 'w2', null)]);
    const counts = await countsAt(log, blobs, cellCountSource, 's1', 4);
    expect(counts.rows()).toEqual([
      ['m1', 'i1', 1],
      ['m2', 'i2', 1],
    ]);
    expect(counts.rows()).toEqual((await truthAt(log, blobs, 's1')).rows());
  });

  it('starts from the base after a compaction and adds only the later entries', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs);
    await edit(replica, [set('m1', 'i1', 'w1', 1), set('m1', 'i2', 'w1', 1)]);
    await compactScenario(log, blobs, cellMachine, 's1');
    await edit(replica, [set('m1', 'i2', 'w1', null), set('m1', 'i3', 'w2', 9)]);
    // Entries below the base may be gone: the count must not need them.
    const pointer = await log.basePointer('s1');
    expect(pointer?.version).toBe(2);
    const counts = await countsAt(log, blobs, cellCountSource, 's1', 3);
    expect(counts.rows()).toEqual([
      ['m1', 'i1', 1],
      ['m1', 'i3', 1],
    ]);
  });

  it('still counts at an older version when the base has moved past it', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs);
    await edit(replica, [set('m1', 'i1', 'w1', 1)]);
    await edit(replica, [set('m1', 'i2', 'w1', 1)]);
    await compactScenario(log, blobs, cellMachine, 's1');
    const counts = await countsAt(log, blobs, cellCountSource, 's1', 2);
    expect(counts.rows()).toEqual([['m1', 'i1', 1]]);
  });

  it('takes the counts of a base entry (an import) and of a copied genesis from their blobs', async () => {
    const { log, blobs } = await fixture();
    const source: CellState = {
      cells: new Map([
        ['m1|i1|w1', 3],
        ['m1|i1|w2', 4],
        ['m2|i3|w1', 0],
      ]),
      intersections: new Set(['i1', 'i2', 'i3']),
    };
    const key = baseBlobKey('s1', 1, 2, 'import-1');
    await blobs.putIfAbsent(key, sealBody(cellMachine.encode(source)));
    await edit(replicaOf(log, blobs), [set('m1', 'i2', 'w1', 1)]);
    await log.append({
      scenarioId: 's1',
      version: 3,
      commitId: 'import:job-1:s1',
      attempt: 1,
      epoch: 1,
      kind: 'base',
      blobKey: key,
      at: 0,
    });
    expect((await countsAt(log, blobs, cellCountSource, 's1', 3)).rows()).toEqual([
      ['m1', 'i1', 2],
      ['m2', 'i3', 1],
    ]);

    await log.append(genesisOn('copy', MODEL_1, key));
    expect((await countsAt(log, blobs, cellCountSource, 'copy', 1)).rows()).toEqual(
      recount(source).rows(),
    );
  });

  it('reports a missing delta blob as a corrupt log', async () => {
    const { log, blobs } = await fixture();
    await log.append({
      scenarioId: 's1',
      version: 2,
      commitId: 'c',
      attempt: 1,
      epoch: 1,
      kind: 'delta',
      blobKey: 'deltas/s1/000000000002-gone.bin',
      at: 0,
    });
    await expect(countsAt(log, blobs, cellCountSource, 's1', 2)).rejects.toThrow(CorruptLogError);
  });

  it('reports effects that drive a count below zero as a corrupt log', async () => {
    const { log, blobs } = await fixture();
    await log.append({
      scenarioId: 's1',
      version: 2,
      commitId: 'c',
      attempt: 1,
      epoch: 1,
      kind: 'delta',
      payload: sealBody(
        encodeJson({
          ops: [],
          effects: [{ measureId: 'm1', intersectionId: 'i1', delta: -1 }],
        }),
      ),
      at: 0,
    });
    await expect(countsAt(log, blobs, cellCountSource, 's1', 2)).rejects.toThrow(CorruptLogError);
  });
});

class GuardError extends Error {
  public constructor(public readonly blocking: Map<string, number>) {
    super('the change would drop intersections that hold values');
    this.name = 'GuardError';
  }
}

/** A model change that removes intersections, guarded as `deleteMember` is (D16). */
async function dropIntersections(
  log: MemoryLogStore,
  blobs: MemoryBlobStore,
  scenarioIds: readonly string[],
  current: readonly string[],
  drop: readonly string[],
  add: readonly string[] = [],
): Promise<{ next: string[]; counted: ValueCounts | undefined; status: string }> {
  const next = [...current.filter((id) => !drop.includes(id)), ...add];
  let counted: ValueCounts | undefined;
  const modelKey = `models/${String(Math.random()).slice(2)}.json`;
  const outcome = await changeModel(log, {
    scenarioIds,
    modelKey,
    prepare: async (frozenAt, nextEpoch) => {
      counted = await frozenCounts(log, blobs, cellCountSource, frozenAt);
      const dropped = new Set(drop);
      const blocking = counted.totalsWhere((id) => dropped.has(id));
      if (blocking.size > 0) {
        throw new GuardError(blocking);
      }
      await blobs.putIfAbsent(modelKey, cellModelDocument(nextEpoch, next));
    },
  });
  return { next, counted, status: outcome.status };
}

describe('the D16 guard of a model change, on counts read in prepare', () => {
  it('counts across every scenario and blocks dropping an intersection with values', async () => {
    const { log, blobs } = await fixture(['s1', 's2']);
    await edit(replicaOf(log, blobs, 's1'), [set('m1', 'i1', 'w1', 1)]);
    await edit(replicaOf(log, blobs, 's2'), [set('m1', 'i2', 'w1', 1), set('m2', 'i2', 'w2', 2)]);

    const blocked = dropIntersections(log, blobs, ['s1', 's2'], ['i1', 'i2', 'i3'], ['i2', 'i3']);
    await expect(blocked).rejects.toThrow(GuardError);
    await blocked.catch((error: unknown) => {
      expect((error as GuardError).blocking).toEqual(
        new Map([
          ['m1', 1],
          ['m2', 1],
        ]),
      );
    });
    // Cancelled: both scenarios were thawed under the old model and edits go on.
    expect(await log.modelHead()).toEqual({ version: 1 });
    await edit(replicaOf(log, blobs, 's2'), [
      set('m1', 'i2', 'w1', null),
      set('m2', 'i2', 'w2', null),
    ]);

    const allowed = await dropIntersections(
      log,
      blobs,
      ['s1', 's2'],
      ['i1', 'i2', 'i3'],
      ['i2', 'i3'],
    );
    expect(allowed.status).toBe('changed');
    // Every replica rebases onto the smaller model without finding values on a dropped row.
    for (const scenarioId of ['s1', 's2']) {
      const view = await replicaOf(log, blobs, scenarioId).read((v) => ({
        epoch: v.epoch,
        intersections: [...v.state.intersections],
      }));
      expect(view).toEqual({ epoch: 2, intersections: ['i1'] });
    }
  });

  it('counts a cleared cell as empty, unlike the row count PostgreSQL uses today', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs);
    await edit(replica, [set('m1', 'i3', 'w1', 1)]);
    await edit(replica, [set('m1', 'i3', 'w1', null)]);
    const result = await dropIntersections(log, blobs, ['s1'], ['i1', 'i2', 'i3'], ['i3']);
    expect(result.status).toBe('changed');
  });

  it('a planner that forgets the effect of a clear is caught: the count goes wrong', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs);
    await edit(replica, [set('m1', 'i1', 'w1', 1)]);
    await replica.commit({
      epoch: 1,
      plan: editCells([set('m1', 'i1', 'w1', null)], { skipClearEffects: true }),
    });
    const counted = await countsAt(log, blobs, cellCountSource, 's1', 3);
    expect(counted.rows()).not.toEqual((await truthAt(log, blobs, 's1')).rows());
  });
});

const MEASURES = ['m1', 'm2'] as const;
const INTERSECTIONS = ['i1', 'i2', 'i3', 'i4', 'i5'] as const;
const WEEKS = ['w1', 'w2'] as const;
const SCENARIOS = ['s1', 's2'] as const;

const editArb = fc.record({
  measureId: fc.constantFrom(...MEASURES),
  intersectionId: fc.constantFrom(...INTERSECTIONS),
  week: fc.constantFrom(...WEEKS),
  value: fc.option(fc.integer({ min: 0, max: 3 }), { nil: null, freq: 3 }),
});

type Command =
  | {
      readonly kind: 'edit';
      readonly scenario: number;
      readonly replica: number;
      readonly edits: CellEdit[];
    }
  | { readonly kind: 'compact'; readonly scenario: number }
  | { readonly kind: 'model'; readonly drop: string[]; readonly add: string[] };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('edit' as const),
      scenario: fc.nat({ max: SCENARIOS.length - 1 }),
      replica: fc.nat({ max: 1 }),
      edits: fc.array(editArb, { minLength: 1, maxLength: 4 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('compact' as const),
      scenario: fc.nat({ max: SCENARIOS.length - 1 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('model' as const),
      drop: fc.subarray([...INTERSECTIONS], { maxLength: 2 }),
      add: fc.subarray([...INTERSECTIONS], { maxLength: 2 }),
    }),
  },
);

describe('property: the index matches a recount under concurrent edits, compactions and model changes', () => {
  it('every count read in prepare, and every count at rest, equals a recount of the values', async () => {
    const coverage = {
      changes: 0,
      blocked: 0,
      compactions: 0,
      prepares: 0,
      nonEmptyPrepares: 0,
      plans: 0,
      commits: 0,
      modelChangedEdits: 0,
    };
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(commandArb, { minLength: 1, maxLength: 4 }), {
          minLength: 1,
          maxLength: 6,
        }),
        async (batches) => {
          const { log, blobs } = await fixture(SCENARIOS, ['i1', 'i2', 'i3']);
          const replicas = SCENARIOS.map((scenarioId) => [
            replicaOf(log, blobs, scenarioId),
            replicaOf(log, blobs, scenarioId),
          ]);
          let model = { version: 1, intersections: ['i1', 'i2', 'i3'] };

          const run = async (command: Command): Promise<void> => {
            switch (command.kind) {
              case 'edit': {
                const replica = replicas[command.scenario]?.[command.replica];
                if (replica === undefined) {
                  return;
                }
                try {
                  const plan = editCells(command.edits);
                  const outcome = await replica.commit({
                    epoch: model.version,
                    plan: (state, version) => {
                      coverage.plans += 1;
                      return plan(state, version);
                    },
                  });
                  if (outcome.status === 'model_changed') {
                    coverage.modelChangedEdits += 1;
                  } else {
                    coverage.commits += 1;
                  }
                } catch (error) {
                  if (!(
                    error instanceof ModelChangingError || error instanceof ScenarioBusyError
                  )) {
                    throw error;
                  }
                }
                return;
              }
              case 'compact':
                await compactScenario(log, blobs, cellMachine, SCENARIOS[command.scenario] ?? 's1');
                coverage.compactions += 1;
                return;
              case 'model': {
                const next = [
                  ...new Set([
                    ...model.intersections.filter((id) => !command.drop.includes(id)),
                    ...command.add,
                  ]),
                ].sort();
                const modelKey = `models/${String(Math.random()).slice(2)}.json`;
                try {
                  const outcome = await changeModel(log, {
                    scenarioIds: SCENARIOS,
                    modelKey,
                    prepare: async (frozenAt, nextEpoch) => {
                      const counted = await frozenCounts(log, blobs, cellCountSource, frozenAt);
                      // The truth: a fresh replica of each scenario, at its frozen version.
                      const truth = new ValueCounts();
                      for (const [scenarioId, version] of frozenAt) {
                        const state = await replicaOf(log, blobs, scenarioId).read((view) => {
                          expect(view.version).toBe(version);
                          return recount(view.state);
                        });
                        truth.addAll(state);
                      }
                      expect(counted.rows()).toEqual(truth.rows());
                      coverage.prepares += 1;
                      if (truth.rows().length > 0) {
                        coverage.nonEmptyPrepares += 1;
                      }
                      const dropped = new Set(
                        model.intersections.filter((id) => !next.includes(id)),
                      );
                      if (counted.totalsWhere((id) => dropped.has(id)).size > 0) {
                        throw new GuardError(new Map());
                      }
                      await blobs.putIfAbsent(modelKey, cellModelDocument(nextEpoch, next));
                    },
                  });
                  if (outcome.status === 'changed') {
                    model = { version: outcome.epoch, intersections: next };
                    coverage.changes += 1;
                  }
                } catch (error) {
                  if (!(error instanceof GuardError)) {
                    throw error;
                  }
                  coverage.blocked += 1;
                }
                return;
              }
            }
          };

          for (const batch of batches) {
            // Commands of a batch run concurrently; model changes run one at a time, as an
            // admin change does (a second one would only get a conflict).
            const models = batch.filter((command) => command.kind === 'model').slice(0, 1);
            await Promise.all([
              ...batch.filter((command) => command.kind !== 'model').map(run),
              ...models.map(run),
            ]);
            for (const scenarioId of SCENARIOS) {
              const version = await tailVersion(log, scenarioId);
              const counted = await countsAt(log, blobs, cellCountSource, scenarioId, version);
              expect(counted.rows()).toEqual((await truthAt(log, blobs, scenarioId)).rows());
            }
          }
        },
      ),
      { numRuns: 300 },
    );
    // A plan that ran more than once per commit lost a race and planned again on the winner.
    expect(coverage.plans - coverage.commits).toBeGreaterThan(50);
    expect(coverage.modelChangedEdits).toBeGreaterThan(5);
    expect(coverage.prepares).toBeGreaterThan(100);
    expect(coverage.nonEmptyPrepares).toBeGreaterThan(50);
    expect(coverage.blocked).toBeGreaterThan(10);
    expect(coverage.changes).toBeGreaterThan(10);
    expect(coverage.compactions).toBeGreaterThan(100);
  });
});
