import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScenarioCubesMachine, scenarioCountSource } from '../cube';
import { attributeStateOf, ScenarioRegistry } from '../cells/scenario_registry';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { genesis, HookedLog } from '../event_log/test_support';
import { textSource } from '../import';
import {
  encodeAttributeDocument,
  type AttributeModelDocument,
  type StandardAttributeDimension,
  type TimeAttributeDimension,
} from '../model_document/attribute_document';
import { AttributeModelChangeService } from '../model_document/attribute_change_service';
import { modelDocumentKey } from '../model_document/document';
import { importItemsFile } from '../model_document/items_importer';
import { attributeDocumentFromCsv } from '../seed/csv_model';
import { importValueLists } from '../seed/seed_model';
import { ImportPipeline, type PipelineModels } from './import_pipeline';
import { MemoryImportJobStore } from './memory_job_store';

/** The datagen fixture the import tests read: the attribute format, a main items file per dimension. */
export const FIXTURE_DIRECTORY = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/small/', import.meta.url),
);

export function fixtureText(file: string): string {
  return readFileSync(join(FIXTURE_DIRECTORY, file), 'utf8');
}

/** The tree model is never read on an attribute head: any use of it fails the test. */
export const noTreeModel: PipelineModels = {
  current: () => Promise.reject(new Error('the tree model was read')),
  apply: () => Promise.reject(new Error('the tree model was changed')),
};

export interface ImportHarness {
  readonly log: HookedLog;
  readonly hooked: HookedLog;
  readonly memory: MemoryLogStore;
  readonly blobs: MemoryBlobStore;
  readonly machine: ScenarioCubesMachine;
  readonly registry: ScenarioRegistry;
  /** The model service of the attribute format; `current()` is the head document. */
  readonly models: AttributeModelChangeService;
  readonly pipeline: ImportPipeline;
  readonly jobs: MemoryImportJobStore;
  /** The document the harness started from (model version 1). */
  readonly document: AttributeModelDocument;
  /** A registry of another instance over the same stores. */
  otherInstance(): ScenarioRegistry;
}

/**
 * Model version 1 on the memory stores, in the attribute format, and a pipeline over a
 * registry, a model service and a job store. The head model is never read as a tree.
 */
export async function importHarness(
  document: AttributeModelDocument,
  options: { spillDirectory?: string; maxRanges?: number; now?: () => number } = {},
): Promise<ImportHarness> {
  const memory = new MemoryLogStore({ initialModelVersion: 0 });
  const hooked = new HookedLog(memory);
  const blobs = new MemoryBlobStore();
  const modelKey = modelDocumentKey('v1');
  await blobs.putIfAbsent(modelKey, await encodeAttributeDocument(document));
  await memory.switchModel({
    expectedHead: 0,
    nextHead: { version: document.modelVersion, modelKey },
    entries: document.scenarios.map((scenario) => ({
      ...genesis(scenario.id, document.modelVersion),
      modelKey,
    })),
  });
  const machine = new ScenarioCubesMachine();
  const registryOf = (): ScenarioRegistry =>
    new ScenarioRegistry(hooked, blobs, new ScenarioCubesMachine(), {
      maxScenarios: 4,
      replica: { sleep: () => Promise.resolve() },
    });
  const registry = registryOf();
  let writes = 0;
  const models = new AttributeModelChangeService({
    log: hooked,
    blobs,
    countSource: scenarioCountSource,
    newId: () => `w${String((writes += 1))}`,
  });
  const pipeline = new ImportPipeline({
    models: noTreeModel,
    scenarios: registry,
    machine,
    documents: models.documents,
    attributeModel: models,
    ...(options.spillDirectory === undefined ? {} : { spillDirectory: options.spillDirectory }),
    ...(options.maxRanges === undefined ? {} : { maxRanges: options.maxRanges }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return {
    log: hooked,
    hooked,
    memory,
    blobs,
    machine,
    registry,
    models,
    pipeline,
    jobs: new MemoryImportJobStore(options.now),
    document,
    otherInstance: registryOf,
  };
}

/** A cell of the DEMAND-like cube of a scenario, as the replica holds it (`null` when empty). */
export async function cellAt(
  harness: ImportHarness,
  scenarioCode: string,
  cubeCode: string,
  measureCode: string,
  memberCodes: readonly string[],
  weekCode: string,
): Promise<number | null> {
  const { document } = await harness.models.current();
  const cube = document.cubes.find((candidate) => candidate.code === cubeCode);
  const time = document.dimensions.find(
    (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
  );
  if (cube === undefined || time === undefined) {
    throw new Error(`the model has no cube ${cubeCode} or no time dimension`);
  }
  const items = cube.dimensionIds.map((dimensionId, position) => {
    const dimension = document.dimensions.find(
      (candidate): candidate is StandardAttributeDimension =>
        candidate.kind === 'standard' && candidate.id === dimensionId,
    ) as StandardAttributeDimension;
    return dimension.mainItems.ids[
      dimension.mainItems.codes.indexOf(memberCodes[position] as string)
    ] as string;
  });
  const documentRow = cube.intersections.ids.findIndex((_, row) =>
    cube.intersections.members.every((column, position) => column[row] === items[position]),
  );
  const measure = document.measures.find(
    (candidate) => candidate.cubeId === cube.id && candidate.code === measureCode,
  );
  const scenario = document.scenarios.find((candidate) => candidate.code === scenarioCode);
  const weekId = time.members.ids[time.members.codes.indexOf(weekCode)] as string;
  return harness.registry.read(scenario?.id as string, (view) => {
    const loaded = attributeStateOf(view.state).cubes.get(cube.id);
    const row = loaded?.structure.rowOf.get(cube.intersections.ids[documentRow] as string);
    const week = loaded?.structure.weekPosition(weekId);
    if (loaded === undefined || row === undefined || week === undefined || measure === undefined) {
      throw new Error(`no cell ${measureCode} ${memberCodes.join('/')} ${weekCode}`);
    }
    return loaded.cube.baseValue(measure.id, row, week);
  });
}

let sequence = 0;
/** A job id no other call of the test process used. */
export function nextJobId(): string {
  sequence += 1;
  return `job-${String(sequence)}`;
}

/**
 * The fixture's model in the attribute format, with nothing imported: the value lists, the
 * main items of both dimensions and both cubes' intersections go in through the same imports
 * the seed runs. No values.
 */
export async function loadedHarness(
  options: Parameters<typeof importHarness>[1] & { document?: AttributeModelDocument } = {},
): Promise<ImportHarness> {
  const { document = attributeDocumentFromCsv(FIXTURE_DIRECTORY), ...rest } = options;
  const harness = await importHarness(document, rest);
  await importValueLists(harness.models, 'test', FIXTURE_DIRECTORY);
  for (const dimension of ['product', 'location']) {
    const file = `items_${dimension}.csv`;
    const items = await importItemsFile(
      harness.models,
      'test',
      dimension.toUpperCase(),
      textSource(file, fixtureText(file)),
    );
    if (items.issues.length > 0) {
      throw new Error(`the fixture main items did not import: ${JSON.stringify(items.issues)}`);
    }
  }
  for (const cube of ['demand', 'pricing']) {
    const report = await harness.pipeline.importIntersections(
      cube.toUpperCase(),
      textSource(`intersections_${cube}.csv`, fixtureText(`intersections_${cube}.csv`)),
      { jobId: nextJobId() },
    );
    if (report.issues.length > 0) {
      throw new Error(`the fixture intersections did not import: ${JSON.stringify(report.issues)}`);
    }
  }
  return harness;
}
