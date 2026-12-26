import { encodeDocument, modelDocumentKey } from '../model_document/document';
import { buildDemoDocument, documentCellMachine } from '../model_document/test_support';
import { DAY_MS, collectGarbage } from './blob_gc';
import { compactScenario } from './compaction';
import { MemoryGcBlobStore, MemoryLogStore } from './memory_stores';
import { ScenarioReplica } from './scenario_replica';
import { editCells, genesis } from './test_support';

export const T0 = 1_000 * DAY_MS;

export async function setup() {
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
