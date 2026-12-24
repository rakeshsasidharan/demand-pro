import { describe, expect, it } from 'vitest';
import { compactScenario } from './compaction';
import { blobStoreOver, deltaBlobKey } from './log_store';
import {
  CorruptLogError,
  ModelChangingError,
  ScenarioBusyError,
  UnknownScenarioError,
  type LogEntry,
} from './log_types';
import {
  InjectedStoreError,
  MemoryBlobStore,
  MemoryLogStore,
  type FaultPlan,
} from './memory_stores';
import { ScenarioReplica, type ReplicaOptions } from './scenario_replica';
import {
  counterMachine,
  encodeJson,
  foldHistory,
  genesis,
  HookedLog,
  increment,
  modelDocument,
  plain,
  scriptedFaults,
  WrongModelError,
  type CounterState,
} from './test_support';
import { LocalDiskSnapshotStore } from '../snapshot/snapshot_store';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealBody } from './stored_format';

const noSleep = (): Promise<void> => Promise.resolve();

async function fixture(
  options: { faults?: FaultPlan; expiry?: 'deferred' | 'immediate' } = {},
): Promise<{ log: MemoryLogStore; blobs: MemoryBlobStore }> {
  const log = new MemoryLogStore({
    ...(options.expiry === undefined ? {} : { expiry: options.expiry }),
  });
  await log.append(genesis('s1'));
  if (options.faults !== undefined) {
    log.faults = options.faults;
  }
  return { log, blobs: new MemoryBlobStore() };
}

function replicaOf(
  log: MemoryLogStore | HookedLog,
  blobs: MemoryBlobStore,
  options: ReplicaOptions = {},
): ScenarioReplica<CounterState> {
  return new ScenarioReplica('s1', log, blobs, counterMachine, { sleep: noSleep, ...options });
}

function valueOf(replica: ScenarioReplica<CounterState>, cell = 'a'): Promise<number> {
  return replica.read((view) => view.state.cells.get(cell) ?? 0);
}

describe('ScenarioReplica', () => {
  it('commits, and other replicas see the commit on their next read', async () => {
    const { log, blobs } = await fixture();
    const a = replicaOf(log, blobs);
    const b = replicaOf(log, blobs);

    const first = await a.commit({ epoch: 1, plan: increment('a') });
    expect(first).toEqual({ status: 'committed', version: 2, result: 1 });
    expect(await valueOf(b)).toBe(1);
    expect(await b.commit({ epoch: 1, plan: increment('a') })).toMatchObject({
      version: 3,
      result: 2,
    });
    expect(await valueOf(a)).toBe(2);
    expect(log.history('s1').map((entry) => entry.version)).toEqual([1, 2, 3]);
  });

  describe('a plan that replaces the state with a base (an import, design §5.5)', () => {
    /** A plan that sets `cell` to `to` by writing the whole state as a base. */
    function replace(
      cell: string,
      to: number,
    ): (state: CounterState) => {
      base: Uint8Array;
      result: number;
    } {
      return (state) => {
        const next = { cells: new Map(state.cells), epochs: state.epochs };
        next.cells.set(cell, to);
        return { base: counterMachine.encode(next), result: to };
      };
    }

    it('appends a base entry with its own blob, and every replica reads the new state', async () => {
      const { log, blobs } = await fixture();
      const a = replicaOf(log, blobs);
      await a.commit({ epoch: 1, plan: increment('a') });
      const outcome = await a.commit({
        epoch: 1,
        commitId: 'import:j:BASE',
        user: 'planner',
        plan: replace('b', 5),
      });
      expect(outcome).toEqual({ status: 'committed', version: 3, result: 5 });
      const entry = log.history('s1')[2] as LogEntry;
      expect(entry).toMatchObject({
        kind: 'base',
        commitId: 'import:j:BASE',
        user: 'planner',
        epoch: 1,
        version: 3,
      });
      expect(entry.payload).toBeUndefined();
      expect(entry.blobKey).toMatch(/^bases\/s1\/\d+-\d+-/);
      const fresh = replicaOf(log, blobs);
      expect(await fresh.read((view) => plain(view.state))).toEqual({
        cells: { a: 1, b: 5 },
        epochs: [],
      });
      // The committing replica holds the same state, and the next delta applies on top of it.
      expect(await valueOf(a, 'b')).toBe(5);
      expect(await fresh.commit({ epoch: 1, plan: increment('b') })).toMatchObject({
        version: 4,
        result: 6,
      });
      expect(await valueOf(a, 'b')).toBe(6);
    });

    it('plans again on the state of the winner after losing the race', async () => {
      const { log, blobs } = await fixture();
      const hooked = new HookedLog(log);
      const winner = replicaOf(log, blobs);
      const loser = replicaOf(hooked, blobs);
      await valueOf(loser);
      let planned = 0;
      hooked.beforeAppend = async () => {
        hooked.beforeAppend = undefined;
        await winner.commit({ epoch: 1, plan: increment('a') });
      };
      const outcome = await loser.commit({
        epoch: 1,
        plan: (state) => {
          planned += 1;
          // The base keeps what the winner wrote: it is built from the state the plan is given.
          return replace('b', 9)(state);
        },
      });
      expect(planned).toBe(2);
      expect(outcome).toMatchObject({ status: 'committed', version: 3 });
      expect(await valueOf(replicaOf(log, blobs), 'a')).toBe(1);
      expect(await valueOf(replicaOf(log, blobs), 'b')).toBe(9);
      expect(log.history('s1').map((entry) => entry.kind)).toEqual(['genesis', 'delta', 'base']);
    });

    it('is found by its commit id after a lost acknowledgement, and written once', async () => {
      const { log, blobs } = await fixture({
        faults: scriptedFaults({ append: ['lost_ack'] }),
      });
      const replica = replicaOf(log, blobs);
      const outcome = await replica.commit({
        epoch: 1,
        commitId: 'import:j:BASE',
        plan: replace('a', 3),
      });
      expect(outcome).toMatchObject({ status: 'committed', version: 2 });
      expect(log.history('s1').filter((entry) => entry.commitId === 'import:j:BASE')).toHaveLength(
        1,
      );
      expect((await replicaOf(log, blobs).findCommit('import:j:BASE', 1))?.version).toBe(2);
    });

    it('refuses a plan that carries both a delta and a base', async () => {
      const { log, blobs } = await fixture();
      await expect(
        replicaOf(log, blobs).commit({
          epoch: 1,
          plan: () => ({
            payload: encodeJson([]),
            base: counterMachine.encode({ cells: new Map(), epochs: [] }),
            result: 0,
          }),
        }),
      ).rejects.toThrow('a delta or a base, not both');
    });
  });

  it('writes nothing when the plan has no payload', async () => {
    const { log, blobs } = await fixture();
    const outcome = await replicaOf(log, blobs).commit({
      epoch: 1,
      plan: () => ({ result: 'nothing to do' }),
    });
    expect(outcome).toEqual({ status: 'unchanged', version: 1, result: 'nothing to do' });
    expect(log.history('s1')).toHaveLength(1);
  });

  it('reports a model change instead of committing against another model', async () => {
    const { log, blobs } = await fixture();
    const outcome = await replicaOf(log, blobs).commit({ epoch: 2, plan: increment('a') });
    expect(outcome).toEqual({ status: 'model_changed', epoch: 1 });
    expect(log.history('s1')).toHaveLength(1);
  });

  it('rejects an unknown scenario', async () => {
    const log = new MemoryLogStore();
    await expect(
      new ScenarioReplica('nope', log, new MemoryBlobStore(), counterMachine).read(() => 0),
    ).rejects.toBeInstanceOf(UnknownScenarioError);
  });

  it('replans on the winner state after losing a race, so no update is lost', async () => {
    const { log, blobs } = await fixture();
    const hooked = new HookedLog(log);
    const winner = replicaOf(log, blobs);
    const loser = replicaOf(hooked, blobs);
    await valueOf(loser);
    let raced = false;
    hooked.beforeAppend = async () => {
      if (!raced) {
        raced = true;
        await winner.commit({ epoch: 1, plan: increment('a') });
      }
    };

    const outcome = await loser.commit({ epoch: 1, plan: increment('a') });

    expect(outcome).toEqual({ status: 'committed', version: 3, result: 2 });
    expect((await foldHistory(log.history('s1'), blobs)).state.cells.get('a')).toBe(2);
  });

  it('gives up with ScenarioBusyError after losing every race, leaving the winners intact', async () => {
    const { log, blobs } = await fixture();
    const hooked = new HookedLog(log);
    const winner = replicaOf(log, blobs);
    const loser = replicaOf(hooked, blobs, { maxAttempts: 3 });
    hooked.beforeAppend = async () => {
      await winner.commit({ epoch: 1, plan: increment('a') });
    };

    await expect(loser.commit({ epoch: 1, plan: increment('a') })).rejects.toBeInstanceOf(
      ScenarioBusyError,
    );
    expect(await valueOf(winner)).toBe(3);
  });

  it.each([
    ['the write landed but the call failed', 'fail_after'],
    ['an SDK retry found the write that had landed', 'lost_ack'],
    ['the call failed before writing', 'fail_before'],
  ] as const)('commits exactly once when %s', async (_name, fault) => {
    const { log, blobs } = await fixture({ faults: scriptedFaults({ append: [fault] }) });
    const replica = replicaOf(log, blobs);

    const outcome = await replica.commit({ epoch: 1, plan: increment('a'), commitId: 'req-1' });

    expect(outcome).toEqual({ status: 'committed', version: 2, result: 1 });
    expect(log.history('s1').filter((entry) => entry.commitId === 'req-1')).toHaveLength(1);
    expect(await valueOf(replica)).toBe(1);
  });

  it('recognises its own write when it lands late, after the retry was sent', async () => {
    const { log, blobs } = await fixture();
    const hooked = new HookedLog(log);
    let delayed: LogEntry | undefined;
    hooked.interceptAppend = async (entry, next) => {
      if (delayed === undefined) {
        // The first put times out; it lands just before the retry reaches the store.
        delayed = entry;
        throw new Error('timeout');
      }
      await log.append(delayed);
      return next();
    };

    const outcome = await replicaOf(hooked, blobs).commit({
      epoch: 1,
      plan: increment('a'),
      commitId: 'req-1',
    });

    expect(outcome).toEqual({ status: 'committed', version: 2, result: 1 });
    expect(log.history('s1').filter((entry) => entry.commitId === 'req-1')).toHaveLength(1);
  });

  it('returns the result of the attempt that landed', async () => {
    const { log, blobs } = await fixture();
    const hooked = new HookedLog(log);
    const other = replicaOf(log, blobs);
    let calls = 0;
    hooked.interceptAppend = async (_entry, next) => {
      calls += 1;
      if (calls === 1) {
        // Attempt 1 lands, but the store reports a lost race; another writer then commits.
        await next();
        await other.commit({ epoch: 1, plan: increment('a') });
        return false;
      }
      return next();
    };

    const outcome = await replicaOf(hooked, blobs).commit({ epoch: 1, plan: increment('a') });

    expect(outcome).toEqual({ status: 'committed', version: 2, result: 1 });
    expect(calls).toBe(1);
  });

  it('stores large payloads in a blob written before the entry', async () => {
    const { log, blobs } = await fixture();
    const ids = ['req-1', 'write-1'];
    const replica = replicaOf(log, blobs, {
      inlineLimitBytes: 100,
      newId: () => ids.shift() ?? 'unexpected',
    });

    await replica.commit({ epoch: 1, plan: increment('a', 500) });

    const [, entry] = log.history('s1');
    expect(entry?.commitId).toBe('req-1');
    expect(entry?.payload).toBeUndefined();
    expect(entry?.blobKey).toBe(deltaBlobKey('s1', 2, 'write-1'));
    expect(blobs.has(entry?.blobKey ?? '')).toBe(true);
    expect(await valueOf(replicaOf(log, blobs))).toBe(1);
  });

  it('writes no entry when the delta blob cannot be written, and the retry succeeds', async () => {
    const { log, blobs } = await fixture();
    blobs.faults = scriptedFaults({ blobPut: ['fail_before'] });
    const replica = replicaOf(log, blobs, { inlineLimitBytes: 100 });

    await expect(replica.commit({ epoch: 1, plan: increment('a', 500) })).rejects.toBeInstanceOf(
      InjectedStoreError,
    );
    expect(log.history('s1')).toHaveLength(1);
    expect(await replica.commit({ epoch: 1, plan: increment('a', 500) })).toMatchObject({
      result: 1,
    });
  });

  it('stays whole when a read fails during catch-up', async () => {
    const { log, blobs } = await fixture();
    const writer = replicaOf(log, blobs, { inlineLimitBytes: 100 });
    const reader = replicaOf(log, blobs);
    await valueOf(reader);
    await writer.commit({ epoch: 1, plan: increment('a', 500) });
    await writer.commit({ epoch: 1, plan: increment('a', 500) });
    blobs.faults = scriptedFaults({ blobGet: ['fail_before'] });

    await expect(valueOf(reader)).rejects.toBeInstanceOf(InjectedStoreError);
    expect(await valueOf(reader)).toBe(2);
  });

  it('loads from the latest base, and a replica left behind reloads across expired entries', async () => {
    const { log, blobs } = await fixture({ expiry: 'immediate' });
    const writer = replicaOf(log, blobs);
    const behind = replicaOf(log, blobs);
    await writer.commit({ epoch: 1, plan: increment('a') });
    expect(await valueOf(behind)).toBe(1);
    for (let index = 0; index < 4; index += 1) {
      await writer.commit({ epoch: 1, plan: increment('a') });
    }

    const compacted = await compactScenario(log, blobs, counterMachine, 's1');
    await writer.commit({ epoch: 1, plan: increment('a') });

    expect(compacted).toMatchObject({ advanced: true, pointer: { version: 6, epoch: 1 } });
    expect(await log.range('s1', 1, 5)).toEqual([]);
    expect(await valueOf(behind)).toBe(6);
    expect(await valueOf(replicaOf(log, blobs))).toBe(6);
    expect(await compactScenario(log, blobs, counterMachine, 's1')).toMatchObject({
      advanced: true,
    });
    expect((await compactScenario(log, blobs, counterMachine, 's1')).advanced).toBe(false);
  });

  it('rebuilds when the log goes back, as after a restore', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs);
    for (let index = 0; index < 2; index += 1) {
      await replica.commit({ epoch: 1, plan: increment('a') });
    }
    const point = log.snapshot();
    for (let index = 0; index < 2; index += 1) {
      await replica.commit({ epoch: 1, plan: increment('a') });
    }
    log.restore(point);
    expect(await valueOf(replica)).toBe(2);
  });

  describe('after a point-in-time restore of the table (S3 is not restored)', () => {
    it('compacts the new timeline into its own base, never the discarded one', async () => {
      const { log, blobs } = await fixture();
      const writer = replicaOf(log, blobs);
      await writer.commit({ epoch: 1, plan: increment('a') });
      const point = log.snapshot();
      await writer.commit({ epoch: 1, plan: increment('a') });
      await writer.commit({ epoch: 1, plan: increment('a') });
      await compactScenario(log, blobs, counterMachine, 's1');

      log.restore(point);
      await writer.commit({ epoch: 1, plan: increment('b') });
      await writer.commit({ epoch: 1, plan: increment('b') });
      expect(log.pointerOf('s1')).toBeUndefined();
      const after = await compactScenario(log, blobs, counterMachine, 's1');

      expect(after).toMatchObject({ advanced: true, pointer: { version: 4 } });
      const fresh = replicaOf(log, blobs);
      expect(await fresh.read((view) => plain(view.state).cells)).toEqual({ a: 1, b: 2 });
    });

    it('stores a reused commit id at a reused version in a new blob', async () => {
      const { log, blobs } = await fixture();
      const writer = replicaOf(log, blobs, { inlineLimitBytes: 100 });
      const point = log.snapshot();
      await writer.commit({ epoch: 1, plan: increment('b') });
      await writer.commit({ epoch: 1, commitId: 'retried', plan: increment('a', 500) });

      log.restore(point);
      await writer.commit({ epoch: 1, plan: increment('a') });
      const outcome = await writer.commit({
        epoch: 1,
        commitId: 'retried',
        plan: increment('a', 500),
      });

      expect(outcome).toEqual({ status: 'committed', version: 3, result: 2 });
      expect(await valueOf(replicaOf(log, blobs))).toBe(2);
      const reference = await foldHistory(log.history('s1'), blobs);
      expect(reference.valueAfter.get('retried')).toBe(2);
    });
  });

  it('refuses an entry written under another model, and drops its state', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs);
    await log.append({
      scenarioId: 's1',
      version: 2,
      commitId: 'bad',
      attempt: 1,
      epoch: 7,
      kind: 'delta',
      at: 0,
      payload: sealBody(encodeJson([{ cell: 'a', expect: 0, set: 1 }])),
    });
    await expect(valueOf(replica)).rejects.toBeInstanceOf(CorruptLogError);
  });

  it('refuses an entry whose blob is missing', async () => {
    const { log, blobs } = await fixture();
    await log.append({
      scenarioId: 's1',
      version: 2,
      commitId: 'gone',
      attempt: 1,
      epoch: 1,
      kind: 'delta',
      at: 0,
      blobKey: 'deltas/s1/missing.bin',
    });
    await expect(valueOf(replicaOf(log, blobs))).rejects.toBeInstanceOf(CorruptLogError);
  });

  describe('model documents', () => {
    const thaw = (modelKey: string): LogEntry => ({
      scenarioId: 's1',
      version: 3,
      commitId: 'change',
      attempt: 1,
      epoch: 2,
      kind: 'thaw',
      at: 0,
      modelKey,
    });
    const freeze: LogEntry = {
      scenarioId: 's1',
      version: 2,
      commitId: 'change',
      attempt: 1,
      epoch: 1,
      kind: 'freeze',
      at: 0,
      freezeUntil: 0,
    };

    it('rebases onto the model document a thaw names', async () => {
      const { log, blobs } = await fixture();
      await blobs.putIfAbsent('models/v2.json', modelDocument(2));
      await log.append(freeze);
      await log.append(thaw('models/v2.json'));

      expect(await replicaOf(log, blobs).read((view) => [view.epoch, view.state.epochs])).toEqual([
        2,
        [2],
      ]);
    });

    it('refuses a thaw whose model document is missing, and keeps nothing half-applied', async () => {
      const { log, blobs } = await fixture();
      const replica = replicaOf(log, blobs);
      expect(await replica.read((view) => view.version)).toBe(1);
      await log.append(freeze);
      await log.append(thaw('models/missing.json'));

      await expect(replica.read((view) => view.version)).rejects.toBeInstanceOf(CorruptLogError);
      await blobs.putIfAbsent('models/missing.json', modelDocument(2));
      expect(await replica.read((view) => [view.version, view.epoch])).toEqual([3, 2]);
    });

    it('refuses the document of another model version', async () => {
      const { log, blobs } = await fixture();
      await blobs.putIfAbsent('models/v7.json', modelDocument(7));
      await log.append(freeze);
      await log.append(thaw('models/v7.json'));

      await expect(replicaOf(log, blobs).read((view) => view.epoch)).rejects.toBeInstanceOf(
        WrongModelError,
      );
    });
  });

  it('waits on a freeze, gives up with ModelChangingError, and thaws an abandoned one', async () => {
    const { log, blobs } = await fixture();
    let clock = 1_000;
    const replica = replicaOf(log, blobs, {
      now: () => clock,
      sleep: () => {
        clock += 10;
        return Promise.resolve();
      },
      freezeWaitMs: 50,
    });
    // A model change froze the scenario and then crashed.
    await log.append({
      scenarioId: 's1',
      version: 2,
      commitId: 'admin',
      attempt: 1,
      epoch: 1,
      kind: 'freeze',
      at: clock,
      freezeUntil: clock + 200,
    });

    await expect(replica.commit({ epoch: 1, plan: increment('a') })).rejects.toBeInstanceOf(
      ModelChangingError,
    );
    clock += 500;
    expect(await replica.commit({ epoch: 1, plan: increment('a') })).toMatchObject({
      status: 'committed',
      version: 4,
      result: 1,
    });
    expect(log.history('s1').map((entry) => [entry.kind, entry.epoch])).toEqual([
      ['genesis', 1],
      ['freeze', 1],
      ['thaw', 1],
      ['delta', 1],
    ]);
  });

  it('gives up with the store error when every write fails, instead of retrying forever', async () => {
    const { log, blobs } = await fixture({
      faults: (point) => (point === 'append' ? 'fail_before' : 'none'),
    });
    await expect(
      replicaOf(log, blobs, { maxAttempts: 4 }).commit({ epoch: 1, plan: increment('a') }),
    ).rejects.toBeInstanceOf(InjectedStoreError);
    expect(log.history('s1')).toHaveLength(1);
  }, 2_000);

  it('gives up when an abandoned freeze cannot be thawed', async () => {
    const { log, blobs } = await fixture();
    await log.append({
      scenarioId: 's1',
      version: 2,
      commitId: 'admin',
      attempt: 1,
      epoch: 1,
      kind: 'freeze',
      at: 0,
      freezeUntil: 1,
    });
    log.faults = (point) => (point === 'append' ? 'fail_before' : 'none');
    await expect(
      replicaOf(log, blobs, { maxAttempts: 4, now: () => 1_000 }).commit({
        epoch: 1,
        plan: increment('a'),
      }),
    ).rejects.toBeInstanceOf(ModelChangingError);
  }, 2_000);

  it('finds the entry of a request for idempotent retries', async () => {
    const { log, blobs } = await fixture();
    const replica = replicaOf(log, blobs, { pageSize: 2 });
    for (const id of ['r1', 'r2', 'r3', 'r4']) {
      await replica.commit({ epoch: 1, plan: increment('a'), commitId: id });
    }
    expect((await replica.findCommit('r3', 1))?.version).toBe(4);
    expect(await replica.findCommit('r3', 5)).toBeUndefined();
    expect(await replica.findCommit('nope', 1)).toBeUndefined();
  });

  it('agrees with a sequential replay after interleaved commits from three replicas', async () => {
    const { log, blobs } = await fixture();
    const replicas = [
      replicaOf(log, blobs),
      replicaOf(log, blobs, { inlineLimitBytes: 50 }),
      replicaOf(log, blobs),
    ];
    await Promise.all(
      replicas.flatMap((replica, index) =>
        Array.from({ length: 5 }, (_, n) =>
          replica.commit({ epoch: 1, plan: increment(n % 2 === 0 ? 'a' : 'b', index * 40) }),
        ),
      ),
    );
    const reference = await foldHistory(log.history('s1'), blobs);
    for (const replica of replicas) {
      expect(await replica.read((view) => plain(view.state))).toEqual(plain(reference.state));
    }
    expect(reference.state.cells.get('a')! + reference.state.cells.get('b')!).toBe(15);
  });
});

describe('blobStoreOver', () => {
  it('stores blobs once through the snapshot store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'demandpro-blobs-'));
    try {
      const blobs = blobStoreOver(new LocalDiskSnapshotStore(root));
      const body = new Uint8Array([1, 2, 3]);
      expect(await blobs.putIfAbsent('deltas/s1/x.bin', body)).toBe(true);
      expect(await blobs.putIfAbsent('deltas/s1/x.bin', new Uint8Array([9]))).toBe(false);
      expect(await blobs.get('deltas/s1/x.bin')).toEqual(body);
      expect(await blobs.get('deltas/s1/none.bin')).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
