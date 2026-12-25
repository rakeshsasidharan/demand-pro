import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compactScenario } from '../event_log/compaction';
import { InjectedStoreError } from '../event_log/memory_stores';
import { ScenarioReplica, type ReplicaOptions } from '../event_log/scenario_replica';
import {
  editOf,
  holdOf,
  leavesOf,
  replicaHarness,
  weeksOf,
  type ReplicaHarness,
} from './replica_test_support';
import { ScenarioCubesMachine, type ScenarioCubesState } from '../cube';

const options: ReplicaOptions = { sleep: () => Promise.resolve() };

/** The values and holds of every cube of a state, in a form that compares with `toEqual`. */
function digest(state: ScenarioCubesState): unknown {
  return [...state.cubes].map(([cubeId, loaded]) => ({
    cubeId,
    rows: loaded.structure.rowIds,
    values: [...loaded.values].map(([measureId, column]) => [
      measureId,
      Array.from(column, (value) => (Number.isNaN(value) ? null : value)),
    ]),
    holds: [...loaded.cube.heldCells()].map(([measureId, cells]) => [measureId, cells]),
  }));
}

async function load(harness: ReplicaHarness): Promise<{ digest: unknown; version: number }> {
  const replica = new ScenarioReplica(
    harness.scenarioId,
    harness.log,
    harness.blobs,
    new ScenarioCubesMachine(),
    options,
  );
  return replica.read((view) => ({ digest: digest(view.state), version: view.version }));
}

async function someEdits(harness: ReplicaHarness, count = 4): Promise<void> {
  const { edits, holds } = harness.instance();
  const products = leavesOf(harness.document, 'PRODUCT');
  const location = leavesOf(harness.document, 'LOCATION')[0] as string;
  const weeks = weeksOf(harness.document);
  for (let i = 0; i < count; i += 1) {
    await edits.edit(
      editOf(harness, {
        product: products[i] as string,
        location,
        period: weeks[i] as string,
        value: 10 + i,
        expected: null,
      }),
    );
  }
  await holds.setHeld(
    holdOf(harness, { product: products[0] as string, location, period: weeks[1] as string }, true),
  );
}

describe('compaction of a scenario of cubes', () => {
  it('writes a base that a new replica equals the full replay from', async () => {
    const harness = await replicaHarness();
    await someEdits(harness);
    const replayed = await load(harness);

    const result = await compactScenario(
      harness.log,
      harness.blobs,
      harness.machine,
      harness.scenarioId,
      options,
    );
    expect(result.advanced).toBe(true);
    expect(result.pointer.version).toBe(replayed.version);
    expect(result.pointer.blobKey).toMatch(/^bases\//);

    const fromBase = await load(harness);
    expect(fromBase.version).toBe(replayed.version);
    expect(fromBase.digest).toEqual(replayed.digest);

    // A commit after the base lands on top of it, on a replica loaded from the base.
    const products = leavesOf(harness.document, 'PRODUCT');
    const edit = await harness.instance().edits.edit(
      editOf(harness, {
        product: products[8] as string,
        location: leavesOf(harness.document, 'LOCATION')[0] as string,
        period: weeksOf(harness.document)[0] as string,
        value: 99,
        expected: null,
      }),
    );
    expect(edit.versions.scenario).toBe(replayed.version + 1);
    expect((await load(harness)).version).toBe(replayed.version + 1);
  });

  it('leaves the tail entry and expires the ones below the base', async () => {
    const harness = await replicaHarness(undefined, { expiry: 'immediate' });
    await someEdits(harness);
    const tail = await harness.log.tail(harness.scenarioId);
    await compactScenario(harness.log, harness.blobs, harness.machine, harness.scenarioId, options);
    expect((await harness.log.tail(harness.scenarioId))?.version).toBe(tail?.version);
    expect(await harness.log.get(harness.scenarioId, 2)).toBeUndefined();
    // The log below the base is gone, and a replica still loads from the base alone.
    expect((await load(harness)).version).toBe(tail?.version);
  });

  it('does not move the pointer back or compact the same tail twice', async () => {
    const harness = await replicaHarness();
    await someEdits(harness);
    const first = await compactScenario(
      harness.log,
      harness.blobs,
      harness.machine,
      harness.scenarioId,
      options,
    );
    const second = await compactScenario(
      harness.log,
      harness.blobs,
      harness.machine,
      harness.scenarioId,
      options,
    );
    expect(second.advanced).toBe(false);
    expect(second.pointer).toEqual(first.pointer);
  });

  it('is exact for any sequence of edits, holds and compactions', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            kind: fc.constantFrom('edit', 'hold', 'release', 'compact'),
            product: fc.integer({ min: 0, max: 5 }),
            week: fc.integer({ min: 0, max: 5 }),
            value: fc.integer({ min: 1, max: 1000 }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        async (steps) => {
          const harness = await replicaHarness(undefined, { expiry: 'immediate' });
          const instance = harness.instance();
          const products = leavesOf(harness.document, 'PRODUCT');
          const location = leavesOf(harness.document, 'LOCATION')[0] as string;
          const weeks = weeksOf(harness.document);
          const current = new Map<string, number | null>();
          for (const step of steps) {
            const product = products[step.product] as string;
            const week = weeks[step.week] as string;
            if (step.kind === 'edit') {
              const key = `${product}|${week}`;
              await instance.edits.edit(
                editOf(harness, {
                  product,
                  location,
                  period: week,
                  value: step.value,
                  expected: current.get(key) ?? null,
                }),
              );
              current.set(key, step.value);
            } else if (step.kind === 'compact') {
              await compactScenario(
                harness.log,
                harness.blobs,
                harness.machine,
                harness.scenarioId,
                options,
              );
            } else {
              await instance.holds.setHeld(
                holdOf(harness, { product, location, period: week }, step.kind === 'hold'),
              );
            }
          }
          const live = await instance.registry.read(harness.scenarioId, (view) =>
            digest(view.state),
          );
          const loaded = await load(harness);
          expect(loaded.digest).toEqual(live);
        },
      ),
      { numRuns: 15 },
    );
  }, 120_000);
});

describe('a crash between the steps of a compaction', () => {
  it('after the blob, before the pointer: leaves an unreferenced blob and an unchanged scenario', async () => {
    const harness = await replicaHarness();
    await someEdits(harness);
    const before = await load(harness);
    harness.log.faults = (point) => (point === 'advanceBase' ? 'fail_before' : 'none');
    await expect(
      compactScenario(harness.log, harness.blobs, harness.machine, harness.scenarioId, options),
    ).rejects.toBeInstanceOf(InjectedStoreError);
    expect(await harness.log.basePointer(harness.scenarioId)).toBeUndefined();
    expect((await load(harness)).digest).toEqual(before.digest);

    harness.log.faults = () => 'none';
    const retry = await compactScenario(
      harness.log,
      harness.blobs,
      harness.machine,
      harness.scenarioId,
      options,
    );
    expect(retry.advanced).toBe(true);
    expect((await load(harness)).digest).toEqual(before.digest);
  });

  it('after the pointer, before the expiry: the base is live and the entries stay', async () => {
    const harness = await replicaHarness(undefined, { expiry: 'immediate' });
    await someEdits(harness);
    const before = await load(harness);
    harness.log.faults = (point) => (point === 'expireThrough' ? 'fail_before' : 'none');
    await expect(
      compactScenario(harness.log, harness.blobs, harness.machine, harness.scenarioId, options),
    ).rejects.toBeInstanceOf(InjectedStoreError);
    expect(await harness.log.basePointer(harness.scenarioId)).toBeDefined();
    expect(await harness.log.get(harness.scenarioId, 2)).toBeDefined();
    expect((await load(harness)).digest).toEqual(before.digest);
  });

  it('with a blob store that fails: nothing changes', async () => {
    const harness = await replicaHarness();
    await someEdits(harness);
    harness.blobs.faults = (point) => (point === 'blobPut' ? 'fail_before' : 'none');
    await expect(
      compactScenario(harness.log, harness.blobs, harness.machine, harness.scenarioId, options),
    ).rejects.toBeInstanceOf(InjectedStoreError);
    expect(await harness.log.basePointer(harness.scenarioId)).toBeUndefined();
  });
});
