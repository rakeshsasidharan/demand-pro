import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { commit, findCommit, uploadImportParts, type CommitResult } from './commit';
import { loadReplica, catchUp } from './replica';
import { CommitGaveUpError, ModelFrozenError, type Fence, type LogItem } from './types';
import {
  createWorld,
  digestOf,
  oracleFold,
  quietly,
  seedScenario,
  setCells,
  type Fault,
  type World,
} from './test_support';

const SCENARIO = 's1';

async function replicaOf(world: World) {
  return quietly(world, () => loadReplica(world.ctx, SCENARIO));
}

/** Every worker commits `rounds` increments of one shared counter, and one cell of its own. */
async function incrementer(world: World, worker: number, rounds: number): Promise<CommitResult[]> {
  const replica = await replicaOf(world);
  const results: CommitResult[] = [];
  for (let round = 0; round < rounds; round += 1) {
    results.push(
      await commit(world.ctx, replica, (r) => ({
        kind: 'edit',
        delta: setCells(
          ['counter', (r.state.cells.get('counter') ?? 0) + 1],
          [`w${worker}.${round}`, round],
        ),
      })),
    );
  }
  return results;
}

function scheduled(world: World, s: fc.Scheduler): void {
  world.setYield(() => s.schedule(Promise.resolve()));
}

const faultPlan = fc.array(fc.constantFrom<Fault>('none', 'none', 'none', 'before', 'after'), {
  maxLength: 40,
});

describe('commit', () => {
  it('claims consecutive versions and applies the delta to the committer', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    const first = await commit(world.ctx, replica, () => ({
      kind: 'edit',
      delta: setCells(['a', 1]),
    }));
    const second = await commit(world.ctx, replica, () => ({
      kind: 'edit',
      delta: setCells(['a', 2]),
    }));
    expect([first, second].map((r) => r.status === 'committed' && r.version)).toEqual([1, 2]);
    expect(replica.state.cells.get('a')).toBe(2);
    expect(world.log.entries(SCENARIO).map((e) => e.version)).toEqual([1, 2]);
  });

  it('reports a rejection from the plan without writing anything', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    const result = await commit(world.ctx, replica, () => ({ reject: 'conflict' }));
    expect(result).toEqual({ status: 'rejected', reason: 'conflict', version: 0 });
    expect(world.log.entries(SCENARIO)).toEqual([]);
    expect(world.blobs.keys().filter((k) => k.startsWith('deltas/'))).toEqual([]);
  });

  it('recomputes the plan from the new head when it loses the race', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const a = await replicaOf(world);
    const b = await replicaOf(world);
    await commit(world.ctx, a, () => ({ kind: 'edit', delta: setCells(['x', 10]) }));
    const seen: Array<number | undefined> = [];
    await commit(world.ctx, b, (r) => {
      seen.push(r.state.cells.get('x'));
      return { kind: 'edit', delta: setCells(['x', (r.state.cells.get('x') ?? 0) + 1]) };
    });
    // b had not seen a's entry; catching up first means its plan already sees x = 10.
    expect(seen).toEqual([10]);
    expect(b.state.cells.get('x')).toBe(11);
  });

  it('resolves a put that was applied but reported failed, without writing twice', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    // Operations that can fail, in order: listLogItems (catch-up), getLogItem is skipped at
    // version 0, blob.put, putLogItem. Fail the put after it applied.
    world.setFaults(['none', 'none', 'after']);
    const result = await commit(world.ctx, replica, () => ({
      kind: 'edit',
      delta: setCells(['a', 1]),
    }));
    expect(result.status).toBe('committed');
    expect(world.log.entries(SCENARIO)).toHaveLength(1);
  });

  it('treats a retried put that finds its own entry as a success (SDK retry)', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    world.setFaults(['none', 'none', 'after', 'before']);
    const result = await commit(world.ctx, replica, () => ({
      kind: 'edit',
      delta: setCells(['a', 1]),
    }));
    expect(result.status).toBe('committed');
    expect(world.log.entries(SCENARIO)).toHaveLength(1);
  });

  it('retries a put that failed before it was applied', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    world.setFaults(['none', 'none', 'before']);
    const result = await commit(world.ctx, replica, () => ({
      kind: 'edit',
      delta: setCells(['a', 1]),
    }));
    expect(result.status).toBe('committed');
    expect(world.log.entries(SCENARIO)).toHaveLength(1);
  });

  it('gives up with the last commit id, and findCommit then shows it never landed', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    const rival = await replicaOf(world);
    // A rival commits between this plan and its put, every time, so the put always loses.
    const plan = async (r: typeof replica) => {
      await commit(world.ctx, rival, () => ({
        kind: 'edit',
        delta: setCells(['rival', r.version]),
      }));
      return { kind: 'edit' as const, delta: setCells(['a', 1]) };
    };
    const error = await commit(world.ctx, replica, plan, { maxAttempts: 3 }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CommitGaveUpError);
    const lastCommitId = (error as CommitGaveUpError).lastCommitId ?? '';
    expect(await findCommit(world.ctx, SCENARIO, lastCommitId, 0)).toBeUndefined();
    const entry = world.log.entries(SCENARIO)[0] as LogItem;
    expect(await findCommit(world.ctx, SCENARIO, entry.commitId, 0)).toEqual(entry);
  });

  it('waits out a live freeze and proceeds once it has expired', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    const fence: Fence = {
      state: 'frozen',
      revision: 1,
      modelVersion: 1,
      freezeId: 'f',
      target: 2,
      expiresAt: world.clock.now() + 1000,
    };
    await world.log.putFence(fence, 0);
    await expect(
      commit(world.ctx, replica, () => ({ kind: 'edit', delta: setCells(['a', 1]) })),
    ).rejects.toBeInstanceOf(ModelFrozenError);
    world.clock.advance(1001);
    const result = await commit(world.ctx, replica, () => ({
      kind: 'edit',
      delta: setCells(['a', 1]),
    }));
    expect(result.status).toBe('committed');
  });

  it('commits an import as one entry that names its parts', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const replica = await replicaOf(world);
    const parts = await uploadImportParts(world.ctx, SCENARIO, 'imp1', [
      setCells(['a', 1], ['b', 2]),
      setCells(['c', 3]),
    ]);
    const result = await commit(world.ctx, replica, () => ({
      kind: 'import',
      delta: { cells: [], holds: [], parts },
    }));
    expect(result.status).toBe('committed');
    expect(world.log.entries(SCENARIO)).toHaveLength(1);
    const fresh = await replicaOf(world);
    await quietly(world, () => catchUp(world.ctx, fresh));
    expect([...fresh.state.cells]).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]);
  });

  it('keeps holds in the same history as edits, so a plan sees every earlier hold', async () => {
    const world = createWorld();
    await seedScenario(world, SCENARIO);
    const a = await replicaOf(world);
    const b = await replicaOf(world);
    await commit(world.ctx, a, () => ({
      kind: 'hold',
      delta: { cells: [], holds: [['leaf1', true]] },
    }));
    const result = await commit(world.ctx, b, (r) =>
      r.state.holds.has('leaf1')
        ? { reject: 'held_in_scope' }
        : { kind: 'edit', delta: setCells(['leaf1', 5]) },
    );
    expect(result).toMatchObject({ status: 'rejected', reason: 'held_in_scope' });
  });
});

describe('invariants under concurrency (fast-check scheduler)', () => {
  it('1 and 2: versions are contiguous, every acknowledgement appears once, no update is lost', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.integer({ min: 2, max: 4 }),
        fc.integer({ min: 1, max: 3 }),
        async (s, workers, rounds) => {
          const world = createWorld();
          await seedScenario(world, SCENARIO);
          scheduled(world, s);
          const all = await s.waitFor(
            Promise.all(Array.from({ length: workers }, (_, w) => incrementer(world, w, rounds))),
          );
          const acknowledged = all.flat().flatMap((r) => (r.status === 'committed' ? [r] : []));
          const entries = world.log.entries(SCENARIO);
          expect(entries.map((e) => e.version)).toEqual(entries.map((_, i) => i + 1));
          expect(acknowledged).toHaveLength(workers * rounds);
          expect(entries.map((e) => e.commitId).sort()).toEqual(
            acknowledged.map((r) => r.commitId).sort(),
          );
          const fold = await oracleFold(world, entries);
          expect(fold.cells.get('counter')).toBe(workers * rounds);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('2: a stale expected value is rejected, never written over a concurrent commit', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 5 }), async (s, workers) => {
        const world = createWorld();
        await seedScenario(world, SCENARIO);
        scheduled(world, s);
        // Each worker reads x, then sets x to its own value expecting what it read.
        const results = await s.waitFor(
          Promise.all(
            Array.from({ length: workers }, async (_, w) => {
              const replica = await replicaOf(world);
              const expected = replica.state.cells.get('x') ?? null;
              return commit(world.ctx, replica, (r) =>
                (r.state.cells.get('x') ?? null) === expected
                  ? { kind: 'edit', delta: setCells(['x', w + 1]) }
                  : { reject: 'conflict' },
              );
            }),
          ),
        );
        // All read x = no data at version 0, so exactly one can have applied against that value.
        expect(results.filter((r) => r.status === 'committed')).toHaveLength(1);
        expect(world.log.entries(SCENARIO)).toHaveLength(1);
      }),
      { numRuns: 60 },
    );
  });

  it('3: every replica that catches up to version n equals the sequential fold of 1..n', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 4 }), async (s, workers) => {
        const world = createWorld();
        await seedScenario(world, SCENARIO);
        scheduled(world, s);
        await s.waitFor(
          Promise.all(Array.from({ length: workers }, (_, w) => incrementer(world, w, 2))),
        );
        const entries = world.log.entries(SCENARIO);
        for (const n of [0, Math.floor(entries.length / 2), entries.length]) {
          const expected = await oracleFold(world, entries.slice(0, n));
          // A replica at n: fold the entries one by one through the real code path.
          const replica = await replicaOf(world);
          await quietly(world, async () => {
            while (replica.version < n) {
              const [next] = await world.log.listLogItems(SCENARIO, replica.version, 1);
              const { applyEntry } = await import('./replica');
              await applyEntry(world.ctx, replica, next as LogItem);
            }
          });
          expect(digestOf(replica.state)).toBe(digestOf(expected));
        }
      }),
      { numRuns: 40 },
    );
  });

  it('4: ambiguous writes resolve through the commit id, with faults and interleavings', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        faultPlan,
        fc.integer({ min: 2, max: 3 }),
        async (s, faults, workers) => {
          const world = createWorld();
          await seedScenario(world, SCENARIO);
          scheduled(world, s);
          world.setFaults(faults);
          const all = await s.waitFor(
            Promise.all(Array.from({ length: workers }, (_, w) => incrementer(world, w, 2))),
          );
          const acknowledged = all.flat().filter((r) => r.status === 'committed');
          const entries = world.log.entries(SCENARIO);
          expect(entries.map((e) => e.version)).toEqual(entries.map((_, i) => i + 1));
          // Every acknowledged commit once; nothing else (a double apply would add entries).
          expect(entries).toHaveLength(workers * 2);
          expect(new Set(entries.map((e) => e.commitId)).size).toBe(entries.length);
          expect(
            acknowledged.map((r) => (r.status === 'committed' ? r.commitId : '')).sort(),
          ).toEqual(entries.map((e) => e.commitId).sort());
          expect((await oracleFold(world, entries)).cells.get('counter')).toBe(workers * 2);
        },
      ),
      { numRuns: 80 },
    );
  });
});
