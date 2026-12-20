import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ensureModelCurrent } from './barrier';
import { commit, uploadImportParts } from './commit';
import { compact, truncateLog } from './compaction';
import { SimulatedCrashError } from './fault_hooks';
import { collectGarbage } from './gc';
import { changeModel, FenceHeldError, FenceLostError } from './model_change';
import { catchUp, loadReplica, type Replica } from './replica';
import { copyScenario, ScenarioExistsError } from './scenario_copy';
import { ConditionFailedError, ModelFrozenError, type Delta } from './types';
import {
  createWorld,
  digestOf,
  oracleFold,
  quietly,
  seedScenario,
  setCells,
  type World,
} from './test_support';

const S1 = 's1';
const S2 = 's2';

const replicaOf = (world: World, id = S1): Promise<Replica> =>
  quietly(world, () => loadReplica(world.ctx, id));

/** A fresh replica built the way a new Lambda instance would: base, then the tail. */
async function freshState(world: World, id = S1): Promise<{ digest: string; replica: Replica }> {
  const replica = await replicaOf(world, id);
  await quietly(world, () => catchUp(world.ctx, replica));
  return { digest: digestOf(replica.state), replica };
}

async function put(world: World, replica: Replica, ...cells: Array<[string, number | null]>) {
  return commit(world.ctx, replica, () => ({ kind: 'edit', delta: setCells(...cells) }));
}

/** The state implied by the acknowledged history alone, never reading the log. */
function historyFold(history: ReadonlyArray<{ version: number; delta: Delta }>): string {
  const cells = new Map<string, number>();
  for (const { delta } of [...history].sort((a, b) => a.version - b.version)) {
    for (const [key, value] of delta.cells) {
      if (value === null) cells.delete(key);
      else cells.set(key, value);
    }
  }
  return JSON.stringify({
    cells: [...cells].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    holds: [],
  });
}

describe('crash safety (invariant 5)', () => {
  it('a crash after the delta upload loses nothing and leaves only an orphan blob', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    await put(world, replica, ['a', 1]);
    // Operations of the next commit: meta read, tip read, list, fence read, fence read, blob.put,
    // putLogItem. Crash on the log put.
    world.crashAt(7);
    await expect(put(world, replica, ['a', 2])).rejects.toBeInstanceOf(SimulatedCrashError);
    world.crashAt(undefined);
    expect(world.log.entries(S1)).toHaveLength(1);
    expect(world.blobs.keys().filter((k) => k.startsWith('deltas/'))).toHaveLength(2);
    expect((await freshState(world)).replica.state.cells.get('a')).toBe(1);
    // The orphan goes once it is old enough, and the live blob stays.
    world.clock.advance(10_000);
    const swept = await collectGarbage(world.ctx, { graceMs: 5_000 });
    expect(swept.deleted).toHaveLength(1);
    expect((await freshState(world)).replica.state.cells.get('a')).toBe(1);
  });

  it('a crash between the base write and the pointer update keeps the old base in force', async () => {
    let foundCrashBetween = false;
    for (let crashPoint = 1; crashPoint < 60; crashPoint += 1) {
      const world = createWorld();
      await seedScenario(world, S1);
      const replica = await replicaOf(world);
      for (let i = 0; i < 4; i += 1) await put(world, replica, [`k${i}`, i]);
      const before = await world.log.getMeta(S1);
      const blobsBefore = (await world.blobs.list('bases/')).length;
      world.crashAt(crashPoint);
      const crashed = await compact(world.ctx, S1, 1).then(
        () => false,
        (error: unknown) => error instanceof SimulatedCrashError,
      );
      world.crashAt(undefined);
      const after = await world.log.getMeta(S1);
      if (crashed && (await world.blobs.list('bases/')).length > blobsBefore) {
        if (after?.baseVersion === before?.baseVersion) {
          foundCrashBetween = true;
        }
      }
      // Whatever the crash point, a fresh replica sees all four entries.
      expect((await freshState(world)).replica.state.cells.size).toBe(4);
    }
    expect(foundCrashBetween).toBe(true);
  });

  it('a crash at any single operation of a commit and compaction run corrupts nothing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 140 }), async (crashPoint) => {
        const world = createWorld();
        await seedScenario(world, S1);
        const replica = await replicaOf(world);
        const history: Array<{ version: number; delta: Delta }> = [];
        world.crashAt(crashPoint);
        try {
          for (let round = 0; round < 6; round += 1) {
            const delta = setCells(['n', round], [`c${round}`, round]);
            const result = await commit(world.ctx, replica, () => ({ kind: 'edit', delta }));
            if (result.status === 'committed') history.push({ version: result.version, delta });
            if (round % 2 === 1) await compact(world.ctx, S1, 1);
          }
        } catch (error) {
          if (!(error instanceof SimulatedCrashError)) throw error;
        }
        world.crashAt(undefined);
        const { digest, replica: fresh } = await freshState(world);
        const entries = world.log.entries(S1);
        // Everything acknowledged is in the log, and a fresh replica (base + tail) equals the
        // fold of the whole log. The entry that was being put when the crash hit may be in too.
        expect(history.every(({ version }) => entries.some((e) => e.version === version))).toBe(
          true,
        );
        expect(entries.map((e) => e.version)).toEqual(entries.map((_, i) => i + 1));
        expect(digest).toBe(digestOf(await oracleFold(world, entries)));
        expect(fresh.version).toBe(entries.length);
      }),
      { numRuns: 140 },
    );
  });
});

describe('compaction (invariant 7)', () => {
  it('a replica loaded from base + tail equals one that replayed the whole log', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    for (let i = 0; i < 5; i += 1) await put(world, replica, [`a${i}`, i], ['n', i]);
    await compact(world.ctx, S1, 1);
    for (let i = 5; i < 8; i += 1) await put(world, replica, [`a${i}`, i], ['n', i]);
    const { digest, replica: loaded } = await freshState(world);
    expect(loaded.version).toBe(8);
    expect(digest).toBe(digestOf(await oracleFold(world, world.log.entries(S1))));
    expect((await world.log.getMeta(S1))?.baseVersion).toBe(5);
  });

  it('does nothing below the threshold and never moves the pointer back', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    await put(world, replica, ['a', 1]);
    expect((await compact(world.ctx, S1, 5)).compacted).toBe(false);
    await put(world, replica, ['a', 2]);
    expect(await compact(world.ctx, S1, 2)).toEqual({ compacted: true, baseVersion: 2 });
    expect((await compact(world.ctx, S1, 1)).compacted).toBe(false);
    expect((await world.log.getMeta(S1))?.baseVersion).toBe(2);
  });

  it('only one of two racing compactors moves the pointer, and both leave a loadable base', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    for (let i = 0; i < 3; i += 1) await put(world, replica, [`a${i}`, i]);
    const [x, y] = await Promise.all([compact(world.ctx, S1, 1), compact(world.ctx, S1, 1)]);
    expect([x.baseVersion, y.baseVersion]).toEqual([3, 3]);
    expect((await freshState(world)).replica.version).toBe(3);
  });

  it('refuses to delete entries above the base, and a lagging replica reloads from the base', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const writer = await replicaOf(world);
    const lagging = await replicaOf(world);
    await put(world, writer, ['a', 1]);
    await quietly(world, () => catchUp(world.ctx, lagging));
    for (let i = 0; i < 6; i += 1) await put(world, writer, [`b${i}`, i]);
    await expect(world.log.deleteLogItems(S1, 6)).rejects.toBeInstanceOf(ConditionFailedError);
    await compact(world.ctx, S1, 1);
    expect(await truncateLog(world.ctx, S1, 1)).toBe(6);
    expect(world.log.entries(S1).map((e) => e.version)).toEqual([7]);
    const applied = await quietly(world, () => catchUp(world.ctx, lagging));
    expect(applied).toBe(-1);
    expect(lagging.version).toBe(7);
    expect(digestOf(lagging.state)).toBe(digestOf(writer.state));
  });

  it('holds under interleaved commits, compactions and truncation', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 3 }), async (s, compactors) => {
        const world = createWorld();
        await seedScenario(world, S1);
        world.setYield(() => s.schedule(Promise.resolve()));
        const history: Array<{ version: number; delta: Delta }> = [];
        const writer = async (id: number) => {
          const replica = await replicaOf(world);
          for (let round = 0; round < 3; round += 1) {
            const delta = setCells([`w${id}.${round}`, round], ['n', id * 10 + round]);
            const result = await commit(world.ctx, replica, () => ({ kind: 'edit', delta }));
            if (result.status === 'committed') history.push({ version: result.version, delta });
          }
        };
        const compacting = async () => {
          for (let i = 0; i < 2; i += 1) {
            await compact(world.ctx, S1, 1);
            await truncateLog(world.ctx, S1, 1);
          }
        };
        await s.waitFor(
          Promise.all([writer(1), writer(2), ...Array.from({ length: compactors }, compacting)]),
        );
        const { digest, replica } = await freshState(world);
        expect(history).toHaveLength(6);
        expect(digest).toBe(historyFold(history));
        expect(replica.version).toBe(6);
      }),
      { numRuns: 60 },
    );
  });
});

describe('model fence (invariant 6)', () => {
  const ttlMs = 60_000;
  const publishModel = async () => undefined;

  it('installs the next model version with one barrier per scenario, then opens the fence', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    await seedScenario(world, S2);
    expect(await changeModel(world.ctx, { ttlMs, publishModel })).toBe(2);
    for (const id of [S1, S2]) {
      expect(world.log.entries(id).map((e) => [e.kind, e.modelVersion])).toEqual([['barrier', 2]]);
    }
    expect(await world.log.getFence()).toMatchObject({ state: 'open', modelVersion: 2 });
  });

  it('turns an edit planned against the old model into a replan against the new one', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    let plans = 0;
    const result = await commit(world.ctx, replica, async (r) => {
      plans += 1;
      if (plans === 1) {
        // The model changes after this plan read the replica and before its put.
        world.log.hooks = undefined;
        const fence = await world.log.getFence();
        await world.log.putFence({ ...fence, revision: fence.revision + 1 }, fence.revision);
        await changeModel(world.ctx, { ttlMs, publishModel });
      }
      return { kind: 'edit', delta: setCells(['a', r.modelVersion]) };
    });
    expect(result.status).toBe('committed');
    expect(plans).toBe(2);
    const entries = world.log.entries(S1);
    expect(entries.map((e) => [e.kind, e.modelVersion])).toEqual([
      ['barrier', 2],
      ['edit', 2],
    ]);
    expect(replica.state.cells.get('a')).toBe(2);
  });

  it('keeps every edit on the model it was planned against, whatever the interleaving', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 2 }), async (s, changes) => {
        const world = createWorld();
        await seedScenario(world, S1);
        await seedScenario(world, S2);
        world.setYield(() => s.schedule(Promise.resolve()));
        const worker = async (id: string, n: number) => {
          const replica = await replicaOf(world, id);
          for (let round = 0; round < 3; round += 1) {
            for (let tries = 0; tries < 2000; tries += 1) {
              try {
                await commit(world.ctx, replica, () => ({
                  kind: 'edit',
                  delta: setCells([`w${n}.${round}`, round]),
                }));
                break;
              } catch (error) {
                if (!(error instanceof ModelFrozenError)) throw error;
                await s.schedule(Promise.resolve());
              }
            }
          }
        };
        const change = async () => {
          for (let tries = 0; tries < 2000; tries += 1) {
            try {
              await changeModel(world.ctx, { ttlMs, publishModel });
              return;
            } catch (error) {
              if (!(error instanceof FenceHeldError)) throw error;
              await s.schedule(Promise.resolve());
            }
          }
        };
        await s.waitFor(
          Promise.all([
            worker(S1, 1),
            worker(S2, 2),
            worker(S1, 3),
            ...Array.from({ length: changes }, change),
          ]),
        );
        const fence = await world.log.getFence();
        expect(fence).toMatchObject({ state: 'open', modelVersion: 1 + changes });
        for (const id of [S1, S2]) {
          const entries = world.log.entries(id);
          let model = 1;
          for (const entry of entries) {
            if (entry.kind === 'barrier') {
              expect(entry.modelVersion).toBeGreaterThan(model);
            } else {
              // An entry after a barrier was planned against the barrier's model, never an older one.
              expect(entry.modelVersion).toBe(model);
            }
            model = entry.modelVersion;
          }
          expect(model).toBe(1 + changes);
          // Folding the log through the real code path raises no protocol violation.
          expect((await freshState(world, id)).replica.modelVersion).toBe(1 + changes);
        }
      }),
      { numRuns: 60 },
    );
  });

  it('refuses a second change while a freeze is live, and blocks edits until it ends', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    const failing = changeModel(world.ctx, {
      ttlMs,
      publishModel: () => Promise.reject(new Error('the admin crashed')),
    });
    await expect(failing).rejects.toThrow('the admin crashed');
    await expect(changeModel(world.ctx, { ttlMs, publishModel })).rejects.toBeInstanceOf(
      FenceHeldError,
    );
    await expect(put(world, replica, ['a', 1])).rejects.toBeInstanceOf(ModelFrozenError);
  });

  it('expires an abandoned freeze: edits resume and the next change rolls the same target forward', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    await seedScenario(world, S2);
    const replica = await replicaOf(world);
    await changeModel(world.ctx, {
      ttlMs,
      publishModel: () => Promise.reject(new Error('the admin crashed')),
    }).catch(() => undefined);
    world.clock.advance(ttlMs + 1);
    expect((await put(world, replica, ['a', 1])).status).toBe('committed');
    expect(world.log.entries(S1).map((e) => e.modelVersion)).toEqual([1]);
    const published: number[] = [];
    const target = await changeModel(world.ctx, {
      ttlMs,
      publishModel: (t) => {
        published.push(t);
        return Promise.resolve();
      },
    });
    expect(target).toBe(2);
    expect(published).toEqual([2]);
    expect(world.log.entries(S1).map((e) => [e.kind, e.modelVersion])).toEqual([
      ['edit', 1],
      ['barrier', 2],
    ]);
  });

  it('an owner whose freeze was taken over finishes its barriers harmlessly and then reports it', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const owner = changeModel(world.ctx, {
      ttlMs,
      publishModel: async (target) => {
        world.clock.advance(ttlMs + 1);
        // Somebody else takes the expired freeze over and finishes the same target.
        expect(await changeModel(world.ctx, { ttlMs, publishModel })).toBe(target);
      },
    });
    await expect(owner).rejects.toBeInstanceOf(FenceLostError);
    expect(world.log.entries(S1).filter((e) => e.kind === 'barrier')).toHaveLength(1);
    expect(await world.log.getFence()).toMatchObject({ state: 'open', modelVersion: 2 });
  });

  it('heals a scenario that missed a published change by appending the barrier before its next edit', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const fence = await world.log.getFence();
    await world.log.putFence(
      { state: 'open', revision: fence.revision + 1, modelVersion: 2 },
      fence.revision,
    );
    const replica = await replicaOf(world);
    expect(replica.modelVersion).toBe(1);
    expect((await put(world, replica, ['a', 1])).status).toBe('committed');
    expect(world.log.entries(S1).map((e) => [e.kind, e.modelVersion])).toEqual([
      ['barrier', 2],
      ['edit', 2],
    ]);
    await ensureModelCurrent(world.ctx, replica);
    expect(world.log.entries(S1)).toHaveLength(2);
  });
});

describe('scenario copy', () => {
  it('starts the copy from the source state at one version, and the two evolve apart', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const source = await replicaOf(world);
    await put(world, source, ['a', 1], ['b', 2]);
    await copyScenario(world.ctx, S1, S2);
    await put(world, source, ['a', 100]);
    const copy = await replicaOf(world, S2);
    expect(copy.version).toBe(0);
    expect(copy.state.cells.get('a')).toBe(1);
    await put(world, copy, ['c', 3]);
    expect((await freshState(world, S1)).replica.state.cells.has('c')).toBe(false);
    expect((await freshState(world, S2)).replica.state.cells.get('a')).toBe(1);
    expect(world.log.entries(S2).map((e) => e.version)).toEqual([1]);
  });

  it('is repeatable for the same state and refuses an existing scenario with other contents', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const source = await replicaOf(world);
    await put(world, source, ['a', 1]);
    await copyScenario(world.ctx, S1, S2);
    await copyScenario(world.ctx, S1, S2);
    await put(world, source, ['a', 2]);
    await expect(copyScenario(world.ctx, S1, S2)).rejects.toBeInstanceOf(ScenarioExistsError);
  });

  it('is refused while a model change holds a live freeze', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    await changeModel(world.ctx, {
      ttlMs: 1000,
      publishModel: () => Promise.reject(new Error('stuck')),
    }).catch(() => undefined);
    await expect(copyScenario(world.ctx, S1, S2)).rejects.toBeInstanceOf(ModelFrozenError);
  });
});

describe('garbage collection and restore', () => {
  it('keeps what the log and the base pointer reference, including import parts, and sweeps the rest', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    const parts = await uploadImportParts(world.ctx, S1, 'imp', [
      setCells(['a', 1]),
      setCells(['b', 2]),
    ]);
    await commit(world.ctx, replica, () => ({
      kind: 'import',
      delta: { cells: [], holds: [], parts },
    }));
    await put(world, replica, ['c', 3]);
    await compact(world.ctx, S1, 1);
    await uploadImportParts(world.ctx, S1, 'abandoned', [setCells(['z', 9])]);
    await world.blobs.put('bases/s1/old', 'x');
    world.clock.advance(100);
    expect((await collectGarbage(world.ctx, { graceMs: 1000 })).deleted).toEqual([]);
    world.clock.advance(5000);
    const { deleted } = await collectGarbage(world.ctx, { graceMs: 1000 });
    // The seed base was replaced by the compaction, so it is garbage too.
    expect(deleted.sort()).toEqual(['bases/s1/0-seed', 'bases/s1/old', 'imports/s1/abandoned/0']);
    expect((await freshState(world)).replica.state.cells.size).toBe(3);
  });

  it('reloads a replica whose log was restored to an earlier time, even at the same version', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const writer = await replicaOf(world);
    const reader = await replicaOf(world);
    for (let i = 0; i < 5; i += 1) await put(world, writer, [`k${i}`, i]);
    await quietly(world, () => catchUp(world.ctx, reader));
    expect(reader.version).toBe(5);
    // The restore brings back the table as of version 3; two different entries are then written.
    world.log.restoreLog(S1, 3);
    const after = await replicaOf(world);
    await quietly(world, () => catchUp(world.ctx, after));
    await put(world, after, ['restored4', 4]);
    await put(world, after, ['restored5', 5]);
    await quietly(world, () => catchUp(world.ctx, reader));
    expect(digestOf(reader.state)).toBe(digestOf(after.state));
    expect(reader.state.cells.has('k4')).toBe(false);
  });

  it('reloads every replica when the epoch is raised', async () => {
    const world = createWorld();
    await seedScenario(world, S1);
    const replica = await replicaOf(world);
    await put(world, replica, ['a', 1]);
    await world.log.bumpEpoch(S1);
    expect(await quietly(world, () => catchUp(world.ctx, replica))).toBe(-1);
    expect(replica.epoch).toBe(1);
    expect(replica.state.cells.get('a')).toBe(1);
  });
});
