import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodeDocument, modelDocumentKey } from '../model_document/document';
import { buildDemoDocument, documentCellMachine } from '../model_document/test_support';
import {
  collectGarbage,
  DAY_MS,
  referencedBlobs,
  UnsafeToCollectError,
  YOUNG_OBJECT_MS,
} from './blob_gc';
import { compactScenario } from './compaction';
import { MemoryGcBlobStore, MemoryLogStore, type MemoryLogSnapshot } from './memory_stores';
import { ScenarioReplica } from './scenario_replica';
import { editCells, genesis } from './test_support';

const T0 = 1_000 * DAY_MS;

async function setup() {
  const clock = { now: T0 };
  const document = buildDemoDocument();
  const blobs = new MemoryGcBlobStore(() => clock.now);
  const log = new MemoryLogStore({ initialModelVersion: 0, expiry: 'immediate' });
  const modelKey = modelDocumentKey('v1');
  await blobs.putIfAbsent(modelKey, await encodeDocument(document));
  const scenarioId = document.scenarios[0]?.id as string;
  await log.switchModel({
    expectedHead: 0,
    nextHead: { version: 1, modelKey },
    entries: [{ ...genesis(scenarioId, 1), modelKey }],
  });
  const options = { inlineLimitBytes: 1, sleep: () => Promise.resolve(), now: () => clock.now };
  let writes = 0;
  const newId = () => `w${String((writes += 1))}`;
  const intersection = document.cubes[0]?.intersections.ids[0] as string;
  const measureId = document.measures[0]?.id as string;
  const week = document.dimensions.find((d) => d.kind === 'time')?.members.ids[3] as string;
  return {
    clock,
    document,
    blobs,
    log,
    modelKey,
    scenarioId,
    /** One commit whose delta is a blob. */
    async commit(value: number) {
      const replica = new ScenarioReplica(scenarioId, log, blobs, documentCellMachine, {
        ...options,
        newId,
      });
      await replica.commit({
        epoch: 1,
        plan: editCells([{ measureId, intersectionId: intersection, week, value }]),
      });
    },
    async compact() {
      await compactScenario(log, blobs, documentCellMachine, scenarioId, { ...options, newId });
    },
    async gc() {
      return collectGarbage(log, blobs, { now: () => clock.now });
    },
    deltaKeys: () => blobs.keys().filter((key) => key.startsWith('deltas/')),
  };
}

describe('blob garbage collection, rule by rule', () => {
  it('references the base pointer, every blob an entry names and the model documents', async () => {
    const s = await setup();
    await s.commit(1);
    await s.commit(2);
    await s.compact();
    const referenced = await referencedBlobs(s.log, s.blobs);
    expect(referenced.has(s.modelKey)).toBe(true);
    expect((await s.log.basePointer(s.scenarioId))?.blobKey).toSatisfy((key: string) =>
      referenced.has(key),
    );
    // The expired entries are gone from the live table but their blobs are still named by what remains
    // only if the entry remains: the tail does, the older deltas do not.
    expect(s.deltaKeys().length).toBe(2);
  });

  it('ignores young objects, retires old unreferenced ones and leaves referenced ones alone', async () => {
    const s = await setup();
    await s.blobs.putIfAbsent('deltas/orphan.bin', new Uint8Array([1]));
    s.clock.now += YOUNG_OBJECT_MS - 1;
    let result = await s.gc();
    expect(result.young).toBe(1);
    expect(result.retired).toEqual([]);

    s.clock.now += 2;
    result = await s.gc();
    expect(result.retired).toEqual(['deltas/orphan.bin']);
    expect(await s.blobs.retiredAt('deltas/orphan.bin')).toBe(s.clock.now);
    expect(await s.blobs.retiredAt(s.modelKey)).toBeUndefined();
    expect(result.deleted).toEqual([]);
  });

  it('deletes only after 16 days retired, and never before', async () => {
    const s = await setup();
    await s.blobs.putIfAbsent('bases/orphan.bin', new Uint8Array([1]));
    s.clock.now += 2 * DAY_MS;
    await s.gc();
    for (let day = 0; day < 16; day += 1) {
      s.clock.now += DAY_MS;
      const result = await s.gc();
      if (day < 15) {
        expect(result.deleted, `day ${String(day)}`).toEqual([]);
      }
    }
    s.clock.now += DAY_MS;
    const result = await s.gc();
    expect(result.deleted).toEqual(['bases/orphan.bin']);
    expect(s.blobs.has('bases/orphan.bin')).toBe(false);
    expect(s.blobs.has(s.modelKey)).toBe(true);
  });

  it('un-retires an object that is referenced again, as after a restore', async () => {
    const s = await setup();
    await s.commit(1);
    const point = s.log.snapshot();
    const [delta] = s.deltaKeys();
    await s.compact();
    await s.commit(2);
    await s.compact();
    // The first delta is below the base now: unreferenced, so it is retired.
    s.clock.now += 2 * DAY_MS;
    await s.gc();
    expect(await s.blobs.retiredAt(delta as string)).toBeDefined();
    // A restore brings its entry back: it is referenced again and loses the tag.
    s.log.restore(point);
    const result = await s.gc();
    expect(result.unretired).toContain(delta);
    expect(await s.blobs.retiredAt(delta as string)).toBeUndefined();
  });

  it('collects nothing when the references cannot be established', async () => {
    const s = await setup();
    await s.blobs.putIfAbsent('deltas/orphan.bin', new Uint8Array([1]));
    s.clock.now += 40 * DAY_MS;
    s.log.faults = (point) => (point === 'range' ? 'fail_before' : 'none');
    await expect(s.gc()).rejects.toThrow();
    expect(s.blobs.has('deltas/orphan.bin')).toBe(true);
    expect(await s.blobs.retiredAt('deltas/orphan.bin')).toBeUndefined();

    s.log.faults = () => 'none';
    const bare = new MemoryLogStore({ initialModelVersion: 0 });
    await expect(collectGarbage(bare, s.blobs)).rejects.toBeInstanceOf(UnsafeToCollectError);
    expect(s.blobs.has('deltas/orphan.bin')).toBe(true);
  });

  it('raises a failure on one object after handling the others', async () => {
    const s = await setup();
    await s.blobs.putIfAbsent('deltas/a.bin', new Uint8Array([1]));
    await s.blobs.putIfAbsent('deltas/b.bin', new Uint8Array([1]));
    s.clock.now += 2 * DAY_MS;
    const retire = s.blobs.retire.bind(s.blobs);
    s.blobs.retire = (key, at) =>
      key === 'deltas/a.bin' ? Promise.reject(new Error('tagging failed')) : retire(key, at);
    await expect(s.gc()).rejects.toBeInstanceOf(AggregateError);
    expect(await s.blobs.retiredAt('deltas/b.bin')).toBeDefined();
  });
});

describe('a restore always finds its blobs (design §7.2)', () => {
  it('holds for any interleaving of commits, compactions, days, restores and runs', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              op: fc.constant('commit' as const),
              value: fc.integer({ min: 1, max: 99 }),
            }),
            fc.record({ op: fc.constant('compact' as const) }),
            fc.record({ op: fc.constant('gc' as const) }),
            fc.record({ op: fc.constant('mark' as const) }),
            fc.record({ op: fc.constant('restore' as const), which: fc.nat() }),
            fc.record({ op: fc.constant('days' as const), days: fc.integer({ min: 1, max: 9 }) }),
          ),
          { minLength: 4, maxLength: 40 },
        ),
        async (steps) => {
          const s = await setup();
          const points: Array<{ at: number; point: MemoryLogSnapshot }> = [
            { at: s.clock.now, point: s.log.snapshot() },
          ];
          let counter = 0;
          for (const step of steps) {
            switch (step.op) {
              case 'commit':
                counter += 1;
                await s.commit(step.value * 1000 + counter);
                break;
              case 'compact':
                await s.compact();
                break;
              case 'gc':
                await s.gc();
                break;
              case 'mark':
                points.push({ at: s.clock.now, point: s.log.snapshot() });
                break;
              case 'days':
                s.clock.now += step.days * DAY_MS;
                break;
              case 'restore': {
                const inWindow = points.filter((p) => s.clock.now - p.at <= 14 * DAY_MS);
                const chosen = inWindow[step.which % Math.max(inWindow.length, 1)];
                if (chosen !== undefined) {
                  s.log.restore(chosen.point);
                  for (const key of await referencedBlobs(s.log, s.blobs)) {
                    expect(s.blobs.has(key), `restored table needs ${key}`).toBe(true);
                  }
                }
                break;
              }
            }
            // No referenced blob is ever deleted, whatever the table looks like right now.
            for (const key of await referencedBlobs(s.log, s.blobs)) {
              expect(s.blobs.has(key), `current table needs ${key}`).toBe(true);
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  }, 120_000);
});
