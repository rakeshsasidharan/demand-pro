import { ScenarioCubesMachine } from '../cube';
import { ScenarioRegistry, treeStateOf } from '../cells/scenario_registry';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { genesis } from '../event_log/test_support';
import { ValueCounts, type CountSource } from '../event_log/value_counts';
import {
  encodeDocument,
  modelDocumentKey,
  type DocumentCube,
  type ModelDocument,
} from '../model_document/document';
import { ModelCache, tupleKey } from '../model_document/loaded_model';
import { ModelChangeService } from '../model_document/model_change_service';
import { ImportPipeline } from './import_pipeline';

/** Counts nothing: these tests hold no values the guards of a model change would protect. */
const noCounts: CountSource = {
  stateCounts: () => new ValueCounts(),
  deltaEffects: () => [],
};

/**
 * An environment whose head model is still in the tree format (tech spec §4.6): the imports
 * that keep reading it until an administrator converts it. Model version 1 on the memory
 * stores, and a pipeline over a registry and the tree model service.
 */
export interface TreeImportHarness {
  readonly memory: MemoryLogStore;
  readonly registry: ScenarioRegistry;
  readonly models: ModelChangeService;
  readonly pipeline: ImportPipeline;
  readonly document: ModelDocument;
}

export async function treeImportHarness(document: ModelDocument): Promise<TreeImportHarness> {
  const memory = new MemoryLogStore({ initialModelVersion: 0 });
  const blobs = new MemoryBlobStore();
  const modelKey = modelDocumentKey('v1');
  await blobs.putIfAbsent(modelKey, await encodeDocument(document));
  await memory.switchModel({
    expectedHead: 0,
    nextHead: { version: document.modelVersion, modelKey },
    entries: document.scenarios.map((scenario) => ({
      ...genesis(scenario.id, document.modelVersion),
      modelKey,
    })),
  });
  const registry = new ScenarioRegistry(memory, blobs, new ScenarioCubesMachine(), {
    maxScenarios: 4,
    replica: { sleep: () => Promise.resolve() },
  });
  let writes = 0;
  const models = new ModelChangeService({
    log: memory,
    blobs,
    cache: new ModelCache(blobs),
    countSource: noCounts,
    newId: () => `w${String((writes += 1))}`,
    retryDelayMs: 1,
  });
  const pipeline = new ImportPipeline({
    models,
    scenarios: registry,
    machine: new ScenarioCubesMachine(),
  });
  return { memory, registry, models, pipeline, document };
}

/** A cell of a cube of a scenario, as the replica holds it (`null` when empty). */
export async function treeCellAt(
  harness: TreeImportHarness,
  scenarioCode: string,
  cubeCode: string,
  measureCode: string,
  memberCodes: readonly string[],
  weekCode: string,
): Promise<number | null> {
  const model = await harness.models.current();
  const { document } = model;
  const cubeIndex = document.cubes.findIndex((cube) => cube.code === cubeCode);
  const cube = document.cubes[cubeIndex] as DocumentCube;
  const ids = cube.dimensionIds.map((dimensionId, position) => {
    const dimensionIndex = model.dimensionIndexById.get(dimensionId) as number;
    const row = model.dimensions[dimensionIndex]?.rowByCode.get(memberCodes[position] as string);
    return document.dimensions[dimensionIndex]?.members.ids[row as number] as string;
  });
  const documentRow = (model.intersectionRowByKey[cubeIndex] as ReadonlyMap<string, number>).get(
    tupleKey(ids),
  ) as number;
  const measure = document.measures.find(
    (candidate) => candidate.cubeId === cube.id && candidate.code === measureCode,
  );
  const scenario = document.scenarios.find((candidate) => candidate.code === scenarioCode);
  return harness.registry.read(scenario?.id as string, (view) => {
    const loaded = treeStateOf(view.state).cubes.get(cube.id);
    const row = loaded?.structure.rowOf.get(cube.intersections.ids[documentRow] as string);
    const member = loaded?.structure.time.codes.indexOf(weekCode) as number;
    const week = loaded?.structure.time.leafLo[member] as number;
    const value = loaded?.values.get(measure?.id as string)?.[
      (row as number) * (loaded?.structure.weekCount ?? 0) + week
    ];
    return value === undefined || Number.isNaN(value) ? null : value;
  });
}
