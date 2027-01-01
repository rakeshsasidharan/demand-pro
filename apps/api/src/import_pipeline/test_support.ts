import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScenarioCubesMachine } from '../cube';
import { ScenarioRegistry, treeStateOf } from '../cells/scenario_registry';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { genesis, HookedLog } from '../event_log/test_support';
import { ValueCounts, type CountSource } from '../event_log/value_counts';
import type { LogStore } from '../event_log/log_store';
import {
  encodeDocument,
  modelDocumentKey,
  type DocumentCube,
  type ModelDocument,
} from '../model_document/document';
import { ModelCache, tupleKey } from '../model_document/loaded_model';
import { ModelChangeService } from '../model_document/model_change_service';
import { modelDocumentFromCsv } from '../seed/csv_model';
import { textSource } from '../import';
import { ImportPipeline } from './import_pipeline';
import { MemoryImportJobStore } from './memory_job_store';

/** The datagen fixture the SQL based import's integration tests use. */
export const FIXTURE_DIRECTORY = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/small/', import.meta.url),
);

/**
 * The datagen fixture writes the attribute format: a main items file per dimension. The tests of
 * the tree model's members import (`levels.csv`, `members.csv`) read the tree files of the same
 * fixture from here, a frozen copy that goes with the tree format (#260).
 */
const TREE_FIXTURE_DIRECTORY = fileURLToPath(new URL('./tree_fixture/', import.meta.url));
const TREE_FILES = new Set(['levels.csv', 'members.csv']);

export function fixtureText(file: string): string {
  const directory = TREE_FILES.has(file) ? TREE_FIXTURE_DIRECTORY : FIXTURE_DIRECTORY;
  return readFileSync(join(directory, file), 'utf8');
}

/** The model document of the datagen fixture: see `modelDocumentFromCsv`. */
export function fixtureDocument(): ModelDocument {
  return modelDocumentFromCsv(FIXTURE_DIRECTORY);
}

/** Counts nothing: these tests hold no values the guards of a members import would protect. */
export const noCounts: CountSource = {
  stateCounts: () => new ValueCounts(),
  deltaEffects: () => [],
};

export interface ImportHarness {
  readonly log: LogStore;
  readonly hooked: HookedLog;
  readonly memory: MemoryLogStore;
  readonly blobs: MemoryBlobStore;
  readonly machine: ScenarioCubesMachine;
  readonly registry: ScenarioRegistry;
  readonly models: ModelChangeService;
  readonly pipeline: ImportPipeline;
  readonly jobs: MemoryImportJobStore;
  readonly document: ModelDocument;
  /** A registry of another instance over the same stores. */
  otherInstance(): ScenarioRegistry;
}

/** Model version 1 on the memory stores, and a pipeline over a registry, a model service and job store. */
export async function importHarness(
  document: ModelDocument,
  options: { spillDirectory?: string; maxRanges?: number; now?: () => number } = {},
): Promise<ImportHarness> {
  const memory = new MemoryLogStore({ initialModelVersion: 0 });
  const hooked = new HookedLog(memory);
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
  const machine = new ScenarioCubesMachine();
  const registryOf = (): ScenarioRegistry =>
    new ScenarioRegistry(hooked, blobs, new ScenarioCubesMachine(), {
      maxScenarios: 4,
      replica: { sleep: () => Promise.resolve() },
    });
  const registry = registryOf();
  let writes = 0;
  const models = new ModelChangeService({
    log: hooked,
    blobs,
    cache: new ModelCache(blobs),
    countSource: noCounts,
    newId: () => `w${String((writes += 1))}`,
    retryDelayMs: 1,
  });
  const pipeline = new ImportPipeline({
    models,
    scenarios: registry,
    machine,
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

let sequence = 0;
/** A job id no other call of the test process used. */
export function nextJobId(): string {
  sequence += 1;
  return `job-${String(sequence)}`;
}

/** A harness with the fixture's members and both cubes' intersections already imported. */
export async function loadedHarness(
  options: Parameters<typeof importHarness>[1] = {},
): Promise<ImportHarness> {
  const harness = await importHarness(fixtureDocument(), options);
  const members = await harness.pipeline.importMembers(
    {
      levels: textSource('levels.csv', fixtureText('levels.csv')),
      members: textSource('members.csv', fixtureText('members.csv')),
    },
    { jobId: nextJobId() },
  );
  if (members.issues.length > 0) {
    throw new Error(`the fixture members did not import: ${JSON.stringify(members.issues)}`);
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
