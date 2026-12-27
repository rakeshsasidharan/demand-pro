import { describe, expect, it } from 'vitest';
import {
  editOf,
  holdOf,
  leavesOf,
  replicaHarness,
  weeksOf,
  type ReplicaHarness,
} from '../cells/replica_test_support';
import { scenarioCountSource, ScenarioCubesMachine } from '../cube';
import { countsAt } from '../event_log/value_counts';
import { cubesCopier } from './cubes_copier';
import { ModelCache } from './loaded_model';
import { ModelChangeService } from './model_change_service';
import type { ScenarioCopier } from './scenario_copy';

const ACTOR = 'ada@example.test';

function serviceOf(h: ReplicaHarness, wrap?: (copier: ScenarioCopier) => ScenarioCopier) {
  let writes = 0;
  const copier = cubesCopier(h.log, h.blobs, new ScenarioCubesMachine());
  return new ModelChangeService({
    log: h.log,
    blobs: h.blobs,
    cache: new ModelCache(h.blobs),
    countSource: scenarioCountSource,
    newId: () => `w${String((writes += 1))}`,
    retryDelayMs: 1,
    copier: wrap === undefined ? copier : wrap(copier),
  });
}

/** A scenario with two edited cells and one held cell. */
async function filled(): Promise<ReplicaHarness> {
  const h = await replicaHarness();
  const instance = h.instance();
  const [first, second] = leavesOf(h.document, 'PRODUCT') as [string, string];
  const location = leavesOf(h.document, 'LOCATION')[0] as string;
  const [week1, week2] = weeksOf(h.document) as [string, string];
  await instance.edits.edit(
    editOf(h, { product: first, location, period: week1, value: 5, expected: null }),
  );
  await instance.edits.edit(
    editOf(h, { product: second, location, period: week2, value: 6, expected: null }),
  );
  await instance.holds.setHeld(holdOf(h, { product: first, location, period: week1 }, true));
  return h;
}

const basesOf = (h: ReplicaHarness, scenarioId: string): string[] =>
  h.blobs.keys().filter((key) => key.startsWith(`bases/${scenarioId}/`));

describe('scenario copy starting from the source base (design §15.4)', () => {
  it('names the source base and writes no blob when the source did not move since its compaction', async () => {
    const h = await filled();
    const service = serviceOf(h);
    const copied = await service.copyScenario(ACTOR, h.scenarioId, { code: 'COPY', name: 'Copy' });
    const copyId = copied.data.scenario.id;
    expect(basesOf(h, copyId)).toEqual([]);
    const pointer = await h.log.basePointer(h.scenarioId);
    const genesis = await h.log.get(copyId, 1);
    expect(genesis).toMatchObject({ kind: 'genesis', blobKey: pointer?.blobKey });
    // The counts come from the base's count section and manifest.
    expect(copied.data.copiedValues).toBe(2);
    expect((await h.log.modelHead()).change).toMatchObject({
      action: 'copy',
      summary: { copiedValues: 2, copiedHolds: 1 },
    });
    // The copy reads the same cells and holds as its source.
    const sourceCounts = await countsAt(h.log, h.blobs, scenarioCountSource, h.scenarioId, 3);
    const copyCounts = await countsAt(h.log, h.blobs, scenarioCountSource, copyId, 1);
    expect(copyCounts.rows()).toEqual(sourceCounts.rows());
    const instance = h.instance();
    const held = await instance.registry.read(copyId, (view) =>
      [...view.state.cubes.values()].flatMap((loaded) => [...loaded.cube.heldCells().values()]),
    );
    expect(held.flat()).toHaveLength(1);
  });

  it('still writes a fresh base when the source moved after its compaction', async () => {
    const h = await filled();
    const [product] = leavesOf(h.document, 'PRODUCT') as [string];
    const location = leavesOf(h.document, 'LOCATION')[0] as string;
    const week3 = weeksOf(h.document)[2] as string;
    const service = serviceOf(h, (copier) => ({
      ...copier,
      compact: async (sourceId) => {
        await copier.compact?.(sourceId);
        // An edit slips in between the compaction and the freeze.
        await h
          .instance()
          .edits.edit(editOf(h, { product, location, period: week3, value: 9, expected: null }));
      },
    }));
    const copied = await service.copyScenario(ACTOR, h.scenarioId, { code: 'COPY', name: 'Copy' });
    const copyId = copied.data.scenario.id;
    expect(basesOf(h, copyId)).toHaveLength(1);
    expect(copied.data.copiedValues).toBe(3);
    const genesis = await h.log.get(copyId, 1);
    expect(genesis?.blobKey).toBe(basesOf(h, copyId)[0]);
  });

  it('copies without compacting when the copier cannot, as before', async () => {
    const h = await filled();
    const service = serviceOf(h, (copier) => ({ copy: copier.copy.bind(copier) }));
    const copied = await service.copyScenario(ACTOR, h.scenarioId, { code: 'COPY', name: 'Copy' });
    expect(basesOf(h, copied.data.scenario.id)).toHaveLength(1);
    expect(copied.data.copiedValues).toBe(2);
  });

  it('keeps the source base alive for the copy: it is referenced by the copy genesis', async () => {
    const h = await filled();
    const service = serviceOf(h);
    const copied = await service.copyScenario(ACTOR, h.scenarioId, { code: 'COPY', name: 'Copy' });
    const { referencedBlobs } = await import('../event_log/blob_gc');
    const referenced = await referencedBlobs(h.log, h.blobs);
    const genesis = await h.log.get(copied.data.scenario.id, 1);
    expect(referenced.has(genesis?.blobKey as string)).toBe(true);
  });
});
