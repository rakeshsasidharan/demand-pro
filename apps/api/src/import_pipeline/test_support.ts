import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MeasureDefinition, TimeConfiguration } from '@demandpro/domain';
import { ScenarioCubesMachine } from '../cube';
import { ScenarioRegistry } from '../cells/scenario_registry';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { genesis, HookedLog } from '../event_log/test_support';
import { ValueCounts, type CountSource } from '../event_log/value_counts';
import type { LogStore } from '../event_log/log_store';
import { parseCsvLine } from '../import/csv';
import {
  encodeDocument,
  modelDocumentKey,
  type DocumentCube,
  type ModelDocument,
} from '../model_document/document';
import { ModelCache, tupleKey } from '../model_document/loaded_model';
import { ModelChangeService } from '../model_document/model_change_service';
import { Counters, emptyColumns, timeDimension } from '../model_document/test_support';
import { textSource } from '../import';
import { ImportPipeline } from './import_pipeline';
import { MemoryImportJobStore } from './memory_job_store';

/** The datagen fixture the SQL based import's integration tests use. */
export const FIXTURE_DIRECTORY = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/small/', import.meta.url),
);

function rows(file: string): Array<Record<string, string>> {
  const [header, ...lines] = readFileSync(join(FIXTURE_DIRECTORY, file), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
  const columns = parseCsvLine(header ?? '');
  return lines.map((line) => {
    const fields = parseCsvLine(line);
    return Object.fromEntries(columns.map((column, index) => [column, fields[index] ?? '']));
  });
}

export function fixtureText(file: string): string {
  return readFileSync(join(FIXTURE_DIRECTORY, file), 'utf8');
}

/**
 * What `loadFixtureModel` creates for the SQL based tests, as a model document: the time
 * dimension and configuration, the standard dimensions (a root, no levels, no members), the
 * scenarios, the cubes (no intersections) and the measures. The files of the fixture then
 * import levels, members, intersections and values into it.
 */
export function fixtureDocument(): ModelDocument {
  const counters = new Counters();
  const [time] = rows('time_configuration.csv');
  const configuration: TimeConfiguration = {
    type: time?.['type'] as TimeConfiguration['type'],
    weekStartDay: Number(time?.['week_start_day']) as 1 | 7,
    horizonStartYear: Number(time?.['horizon_start_year']),
    horizonEndYear: Number(time?.['horizon_end_year']),
    ...(time?.['closed_through'] === '' ? {} : { closedThrough: time?.['closed_through'] }),
  } as TimeConfiguration;
  const timeMembers = timeDimension(counters, 0, configuration);
  const dimensions = rows('dimensions.csv').map((row) => {
    const members = emptyColumns(false);
    members.ids.push(counters.take('member'));
    members.codes.push('ALL');
    members.names.push('All');
    members.parentIds.push(null);
    members.levelIds.push(null);
    members.sortOrders.push(0);
    return {
      id: counters.take('dimension'),
      code: row['code'] as string,
      name: row['name'] as string,
      kind: 'standard' as const,
      levels: [],
      members,
    };
  });
  const cubes: DocumentCube[] = rows('cubes.csv').map((row) => ({
    id: counters.take('cube'),
    code: row['code'] as string,
    name: row['name'] as string,
    dimensionIds: (row['dimension_codes'] as string)
      .split('|')
      .map((code) => dimensions.find((dimension) => dimension.code === code)?.id as string),
    intersections: {
      ids: [],
      members: (row['dimension_codes'] as string).split('|').map(() => []),
    },
  }));
  const measures: MeasureDefinition[] = rows('measures.csv').map((row) => ({
    id: counters.take('measure'),
    code: row['code'] as string,
    name: row['name'] as string,
    cubeId: cubes.find((cube) => cube.code === row['cube_code'])?.id as string,
    displayOrder: Number(row['display_order']),
    aggregation: withDimensionIds(
      JSON.parse(row['aggregation'] as string) as MeasureDefinition['aggregation'],
      [...dimensions, timeMembers],
    ),
    editable: row['editable'] === 'true',
    spreadFallback: row['spread_fallback'] as MeasureDefinition['spreadFallback'],
    ...(row['validation'] === ''
      ? {}
      : { validation: JSON.parse(row['validation'] as string) as MeasureDefinition['validation'] }),
    numberFormat: JSON.parse(row['number_format'] as string) as MeasureDefinition['numberFormat'],
  }));
  const scenarios = rows('scenarios.csv').map((row) => ({
    id: counters.take('scenario'),
    code: row['code'] as string,
    name: row['name'] as string,
    isDefault: row['is_default'] === 'true',
    status: 'active' as const,
  }));
  const document: ModelDocument = {
    format: 1,
    modelVersion: 1,
    nextId: counters.snapshot(),
    time: configuration,
    dimensions: [...dimensions, timeMembers],
    cubes,
    measures,
    worksheets: [],
    scenarios,
  };
  document.nextId = counters.snapshot();
  return document;
}

/** The fixture names dimensions by code in its aggregation rules; the document uses their ids. */
function withDimensionIds(
  aggregation: MeasureDefinition['aggregation'],
  dimensions: ReadonlyArray<{ id: string; code: string }>,
): MeasureDefinition['aggregation'] {
  const overrides = (aggregation as { overrides?: Array<{ dimensionId: string }> }).overrides;
  if (overrides === undefined) {
    return aggregation;
  }
  return {
    ...aggregation,
    overrides: overrides.map((override) => ({
      ...override,
      dimensionId:
        dimensions.find((d) => d.code === override.dimensionId)?.id ?? override.dimensionId,
    })),
  } as MeasureDefinition['aggregation'];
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
    const loaded = view.state.cubes.get(cube.id);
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
