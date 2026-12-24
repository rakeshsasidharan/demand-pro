import { describe, expect, it } from 'vitest';
import { baseBlobKey, MAX_SWITCH_ENTRIES, type ModelSwitch } from './log_store';
import { ModelChangeOutcomeUnknownError, ModelChangingError } from './log_types';
import { MemoryBlobStore, MemoryLogStore } from './memory_stores';
import { changeModel, DEFAULT_FREEZE_LEASE_MS, DEFAULT_SWITCH_MARGIN_MS } from './model_fence';
import { ScenarioReplica } from './scenario_replica';
import {
  counterMachine,
  genesis,
  HookedLog,
  increment,
  modelDocument,
  plain,
  scriptedFaults,
  type CounterState,
} from './test_support';
import { sealBody } from './stored_format';

async function fixture(): Promise<{ log: MemoryLogStore; blobs: MemoryBlobStore }> {
  const log = new MemoryLogStore();
  await log.append(genesis('s1'));
  await log.append(genesis('s2'));
  return { log, blobs: new MemoryBlobStore() };
}

function replicaOf(
  log: MemoryLogStore,
  blobs: MemoryBlobStore,
  scenarioId = 's1',
  clock?: { now: number },
): ScenarioReplica<CounterState> {
  return new ScenarioReplica(scenarioId, log, blobs, counterMachine, {
    sleep: () => {
      if (clock !== undefined) {
        clock.now += 10;
      }
      return Promise.resolve();
    },
    freezeWaitMs: 30,
    ...(clock === undefined ? {} : { now: () => clock.now }),
  });
}

describe('changeModel', () => {
  it('freezes every scenario, prepares on the frozen state, then switches and thaws atomically', async () => {
    const { log, blobs } = await fixture();
    const clock = { now: 0 };
    const writer = replicaOf(log, blobs, 's1', clock);
    await writer.commit({ epoch: 1, plan: increment('a') });
    const seen: number[] = [];

    const outcome = await changeModel(
      log,
      {
        scenarioIds: ['s1', 's2'],
        modelKey: 'models/v2.json',
        prepare: async (frozenAt, nextEpoch) => {
          await blobs.putIfAbsent('models/v2.json', modelDocument(nextEpoch));
          seen.push(await replicaOf(log, blobs).read((view) => view.version));
          // Writers are held while the change is prepared.
          await expect(writer.commit({ epoch: 1, plan: increment('a') })).rejects.toBeInstanceOf(
            ModelChangingError,
          );
          return { frozenAt: Object.fromEntries(frozenAt), nextEpoch };
        },
      },
      { now: () => clock.now },
    );

    expect(outcome).toEqual({
      status: 'changed',
      epoch: 2,
      result: { frozenAt: { s1: 3, s2: 2 }, nextEpoch: 2 },
    });
    expect(seen).toEqual([3]);
    expect(log.currentModelVersion()).toBe(2);
    expect(log.history('s1').map((entry) => [entry.kind, entry.epoch, entry.modelKey])).toEqual([
      ['genesis', 1, undefined],
      ['delta', 1, undefined],
      ['freeze', 1, undefined],
      ['thaw', 2, 'models/v2.json'],
    ]);
    expect(await log.modelHead()).toEqual({ version: 2, modelKey: 'models/v2.json' });
    // The old model is refused; the new one commits on the rebased state.
    expect(await writer.commit({ epoch: 1, plan: increment('a') })).toEqual({
      status: 'model_changed',
      epoch: 2,
    });
    expect(await writer.commit({ epoch: 2, plan: increment('a') })).toMatchObject({ result: 2 });
    expect(await writer.read((view) => plain(view.state))).toEqual({
      cells: { a: 2 },
      epochs: [2],
    });
  });

  it('records what the change did on the new head (design §5.3)', async () => {
    const { log } = await fixture();
    const change = {
      user: 'ada@example.test',
      entity: 'dimension',
      entityId: '7',
      action: 'create' as const,
      summary: { code: 'CHANNEL' },
    };
    const outcome = await changeModel(log, {
      scenarioIds: ['s1', 's2'],
      modelKey: 'models/v2.json',
      change,
      prepare: () => Promise.resolve(),
    });
    expect(outcome.status).toBe('changed');
    expect(await log.modelHead()).toEqual({ version: 2, modelKey: 'models/v2.json', change });
  });

  it('builds the change record from the result of prepare when given a function', async () => {
    const { log } = await fixture();
    const outcome = await changeModel(log, {
      scenarioIds: ['s1', 's2'],
      change: (copied: number) => ({
        user: 'ada@example.test',
        entity: 'scenario',
        entityId: '9',
        action: 'copy',
        summary: { copiedValues: copied },
      }),
      prepare: () => Promise.resolve(42),
    });
    expect(outcome).toMatchObject({ status: 'changed', result: 42 });
    expect((await log.modelHead()).change?.summary).toEqual({ copiedValues: 42 });
  });

  it('thaws under the old model when prepare throws', async () => {
    const { log, blobs } = await fixture();
    await expect(
      changeModel(log, {
        scenarioIds: ['s1', 's2'],
        prepare: () => Promise.reject(new Error('guard D16 refused the change')),
      }),
    ).rejects.toThrow('guard D16');
    expect(log.currentModelVersion()).toBe(1);
    expect(log.history('s2').map((entry) => [entry.kind, entry.epoch])).toEqual([
      ['genesis', 1],
      ['freeze', 1],
      ['thaw', 1],
    ]);
    expect(await replicaOf(log, blobs).commit({ epoch: 1, plan: increment('a') })).toMatchObject({
      status: 'committed',
    });
  });

  it('changes nothing when its freeze expired and a writer went on', async () => {
    const { log, blobs } = await fixture();
    const clock = { now: 0 };
    const writer = replicaOf(log, blobs, 's1', clock);

    const outcome = await changeModel(
      log,
      {
        scenarioIds: ['s1', 's2'],
        prepare: async () => {
          clock.now += 1_000;
          await writer.commit({ epoch: 1, plan: increment('a') });
        },
      },
      // No margin: the switch itself must find the overtaken freeze and fail as a whole.
      { now: () => clock.now, leaseMs: 100, switchMarginMs: -10_000 },
    );

    expect(outcome).toEqual({ status: 'conflict' });
    expect(log.currentModelVersion()).toBe(1);
    expect(await writer.read((view) => view.state.cells.get('a'))).toBe(1);
    expect(log.history('s2').at(-1)).toMatchObject({ kind: 'thaw', epoch: 1 });
  });

  it('cancels instead of switching when prepare leaves too little of the lease', async () => {
    const { log, blobs } = await fixture();
    const clock = { now: 0 };
    let switches = 0;
    const counted = new (class extends HookedLog {
      public override switchModel(change: ModelSwitch): Promise<boolean> {
        switches += 1;
        return super.switchModel(change);
      }
    })(log);

    const outcome = await changeModel(
      counted,
      {
        scenarioIds: ['s1', 's2'],
        prepare: () => {
          clock.now += 29_000;
          return Promise.resolve();
        },
      },
      { now: () => clock.now },
    );

    expect(outcome).toEqual({ status: 'conflict' });
    expect(switches).toBe(0);
    expect(log.currentModelVersion()).toBe(1);
    for (const scenarioId of ['s1', 's2']) {
      expect(log.history(scenarioId).map((entry) => [entry.kind, entry.epoch])).toEqual([
        ['genesis', 1],
        ['freeze', 1],
        ['thaw', 1],
      ]);
    }
    expect(await replicaOf(log, blobs).commit({ epoch: 1, plan: increment('a') })).toMatchObject({
      status: 'committed',
    });
  });

  it('switches when prepare ends just inside the margin', async () => {
    const { log } = await fixture();
    const clock = { now: 0 };
    const outcome = await changeModel(
      log,
      {
        scenarioIds: ['s1'],
        prepare: () => {
          clock.now += DEFAULT_FREEZE_LEASE_MS - DEFAULT_SWITCH_MARGIN_MS;
          return Promise.resolve();
        },
      },
      { now: () => clock.now },
    );
    expect(outcome).toMatchObject({ status: 'changed', epoch: 2 });
  });

  it('creates a copied scenario under the new model in the same switch', async () => {
    const { log, blobs } = await fixture();
    const source = replicaOf(log, blobs);
    await source.commit({ epoch: 1, plan: increment('a') });
    await source.commit({ epoch: 1, plan: increment('a') });

    const copyKey = baseBlobKey('s3', 2, 1, 'copy-1');
    const outcome = await changeModel(log, {
      scenarioIds: ['s1', 's2'],
      newScenarios: [{ scenarioId: 's3', blobKey: copyKey }],
      prepare: async () => {
        const body = await replicaOf(log, blobs).read((view) => counterMachine.encode(view.state));
        await blobs.putIfAbsent(copyKey, sealBody(body));
      },
    });

    expect(outcome.status).toBe('changed');
    const copy = replicaOf(log, blobs, 's3');
    expect(await copy.read((view) => [plain(view.state), view.epoch])).toEqual([
      { cells: { a: 2 }, epochs: [] },
      2,
    ]);
    expect(await copy.commit({ epoch: 2, plan: increment('a') })).toMatchObject({ result: 3 });
    expect(await source.read((view) => view.state.cells.get('a'))).toBe(2);
  });

  it('refuses to start while another change holds a scenario', async () => {
    const { log } = await fixture();
    await expect(
      changeModel(log, {
        scenarioIds: ['s1', 's2'],
        prepare: () => changeModel(log, { scenarioIds: ['s1'], prepare: () => Promise.resolve() }),
      }),
    ).rejects.toBeInstanceOf(ModelChangingError);
    expect(log.currentModelVersion()).toBe(1);
  });

  it.each(['fail_after', 'lost_ack'] as const)(
    'reports a switch that landed although the call reported %s',
    async (fault) => {
      const { log } = await fixture();
      log.faults = scriptedFaults({ switchModel: [fault] });
      const outcome = await changeModel(log, {
        scenarioIds: ['s1', 's2'],
        prepare: () => Promise.resolve(),
      });
      expect(outcome.status).toBe('changed');
      expect(log.currentModelVersion()).toBe(2);
      expect(log.history('s1').map((entry) => entry.kind)).toEqual(['genesis', 'freeze', 'thaw']);
    },
  );

  it('thaws and reports a conflict when the switch never landed', async () => {
    const { log } = await fixture();
    log.faults = scriptedFaults({ switchModel: ['fail_before'] });
    const outcome = await changeModel(log, {
      scenarioIds: ['s1'],
      prepare: () => Promise.resolve(),
    });
    expect(outcome).toEqual({ status: 'conflict' });
    expect(log.currentModelVersion()).toBe(1);
    expect(log.history('s1').at(-1)).toMatchObject({ kind: 'thaw', epoch: 1 });
  });

  it('learns that a switch landed even when the first look at it fails too', async () => {
    // Found by the property test: the switch landed, its reply failed, and so did the read
    // that should have told; the change was reported as failed although it had happened.
    const { log } = await fixture();
    log.faults = scriptedFaults({
      switchModel: ['fail_after'],
      get: ['fail_before', 'fail_before'],
    });
    const outcome = await changeModel(log, {
      scenarioIds: ['s1', 's2'],
      prepare: () => Promise.resolve(),
    });
    expect(outcome.status).toBe('changed');
    expect(log.currentModelVersion()).toBe(2);
    for (const scenario of ['s1', 's2']) {
      expect(log.history(scenario).map((entry) => [entry.kind, entry.epoch])).toEqual([
        ['genesis', 1],
        ['freeze', 1],
        ['thaw', 2],
      ]);
    }
  });

  it('reports an unknown outcome when the store never answers, leaving every scenario consistent', async () => {
    const { log, blobs } = await fixture();
    log.faults = (point) =>
      point === 'switchModel' ? 'fail_after' : point === 'get' ? 'fail_before' : 'none';
    await expect(
      changeModel(log, { scenarioIds: ['s1', 's2'], prepare: () => Promise.resolve() }),
    ).rejects.toBeInstanceOf(ModelChangeOutcomeUnknownError);
    log.faults = () => 'none';
    expect(log.currentModelVersion()).toBe(2);
    expect(await replicaOf(log, blobs, 's2').read((view) => view.epoch)).toBe(2);
  });

  it('refuses more scenarios than one transaction can switch', async () => {
    const { log } = await fixture();
    const scenarioIds = Array.from({ length: MAX_SWITCH_ENTRIES + 1 }, (_, index) => `s${index}`);
    await expect(
      changeModel(log, { scenarioIds, prepare: () => Promise.resolve() }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});
