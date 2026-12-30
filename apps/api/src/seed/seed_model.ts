import { randomUUID } from 'node:crypto';
import { convertToAttributeModel } from '../model_document/convert_attributes_service';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDocumentServices, type DocumentStores } from '../document_app';
import { ModelCache } from '../model_document/loaded_model';
import { textSource } from '../import';
import { ImportPipeline } from '../import_pipeline/import_pipeline';
import { textValuesSource } from '../import_pipeline/values_source';
import { encodeDocument, modelDocumentKey } from '../model_document/document';
import { modelDocumentFromCsv } from './csv_model';

export interface SeedSummary {
  /** False when the environment already has a model: nothing was written. */
  readonly seeded: boolean;
  readonly scenarios: number;
  readonly intersections: number;
  readonly values: number;
  /** With `replace`: the model document that was replaced. It stays in the blob store. */
  readonly replacedModelKey?: string;
}

export interface SeedOptions {
  /** A datagen fixture folder: `tools/datagen/fixtures/small` or the output of the generator. */
  readonly directory: string;
  /** Who the imports and the worksheet are recorded for. Default `seed`. */
  readonly user?: string;
  /** Where interleaved value files are split. Default: the system temporary directory. */
  readonly spillDirectory?: string;
  /**
   * Replace the model of an environment that already has one, as a new model version. Every
   * id of the new document follows on from the old document's, so the old scenarios, whose
   * logs stay where they are, are never mistaken for new ones. Meant for an environment that
   * nobody is editing: the switch fails if the model changes while the seed runs.
   */
  readonly replace?: boolean;
  /**
   * Convert the seeded model to attribute dimensions once it is loaded (tech spec §4.6), so the
   * seeded environment is in the attribute format. Off by default until the API reads that
   * format everywhere (#228 and the issues after it).
   */
  readonly attributes?: boolean;
}

const SEED_WORKSHEET = 'Demand review';

function fail(what: string, issues: ReadonlyArray<{ file: string; row: number; reason: string }>) {
  const first = issues[0];
  return new Error(
    `the ${what} did not import: ${first?.file ?? ''} row ${String(first?.row ?? 0)}: ${first?.reason ?? 'unknown'}`,
  );
}

/**
 * Writes the demo model into an empty environment (design §19.2): the model document of a
 * datagen fixture (time, dimensions, cubes, measures, scenarios), then its levels, members,
 * intersections and values through the same import pipeline the admin pages use, and a
 * worksheet over the demand cube. Locally the stores are in memory; in dev they are the table
 * and the data bucket. It does nothing when the environment already has a model, so it is safe
 * to run again, unless `replace` asks it to put the fixture in as a new model version.
 */
export async function seedDemoModel(
  stores: DocumentStores,
  options: SeedOptions,
): Promise<SeedSummary> {
  const head = await stores.log.modelHead();
  if (head.modelKey !== undefined && options.replace !== true) {
    return { seeded: false, scenarios: 0, intersections: 0, values: 0 };
  }
  const replaced = head.modelKey;
  const previous =
    replaced === undefined
      ? undefined
      : (await new ModelCache(stores.blobs).get(head.version, replaced)).document;
  const user = options.user ?? 'seed';
  const directory = options.directory;
  const version = head.version + 1;
  const document = {
    ...modelDocumentFromCsv(directory, previous?.nextId),
    modelVersion: version,
  };
  const modelKey = modelDocumentKey(`seed-${randomUUID()}`);
  await stores.blobs.putIfAbsent(modelKey, await encodeDocument(document));
  const switched = await stores.log.switchModel({
    expectedHead: head.version,
    nextHead: { version, modelKey },
    entries: document.scenarios.map((scenario) => ({
      scenarioId: scenario.id,
      version: 1,
      commitId: `genesis-${scenario.id}`,
      attempt: 1,
      epoch: version,
      kind: 'genesis' as const,
      at: Date.now(),
      modelKey,
    })),
  });
  if (!switched) {
    if (replaced !== undefined) {
      throw new Error(
        `the model changed from version ${String(head.version)} while seeding; nothing was replaced`,
      );
    }
    return { seeded: false, scenarios: 0, intersections: 0, values: 0 };
  }

  const services = createDocumentServices(stores);
  const pipeline = new ImportPipeline({
    models: services.models,
    scenarios: services.scenarios,
    machine: services.machine,
    spillDirectory: options.spillDirectory ?? tmpdir(),
  });
  const text = (file: string): Promise<string> => readFile(join(directory, file), 'utf8');
  let jobs = 0;
  const request = () => ({ jobId: `seed-${randomUUID()}-${String((jobs += 1))}`, user });

  const members = await pipeline.importMembers(
    {
      levels: textSource('levels.csv', await text('levels.csv')),
      members: textSource('members.csv', await text('members.csv')),
    },
    request(),
  );
  if (members.issues.length > 0) {
    throw fail('members', members.issues);
  }
  let intersections = 0;
  let values = 0;
  for (const cube of document.cubes) {
    const stem = cube.code.toLowerCase();
    if (existsSync(join(directory, `intersections_${stem}.csv`))) {
      const report = await pipeline.importIntersections(
        cube.code,
        textSource(`intersections_${stem}.csv`, await text(`intersections_${stem}.csv`)),
        request(),
      );
      if (report.issues.length > 0) {
        throw fail(`${cube.code} intersections`, report.issues);
      }
      intersections += report.stats['intersectionsCreated'] ?? 0;
    }
    if (existsSync(join(directory, `values_${stem}.csv`))) {
      const report = await pipeline.importValues(
        cube.code,
        textValuesSource(`values_${stem}.csv`, await text(`values_${stem}.csv`)),
        request(),
      );
      if (report.issues.length > 0) {
        throw fail(`${cube.code} values`, report.issues);
      }
      values += report.stats['cellsCreated'] ?? 0;
    }
  }

  // A worksheet over the first cube, with its measures and the whole horizon.
  const model = await new ModelCache(stores.blobs).get(
    (await stores.log.modelHead()).version,
    (await stores.log.modelHead()).modelKey as string,
  );
  const first = model.document.cubes[0];
  if (first !== undefined) {
    const time = model.document.dimensions.find((dimension) => dimension.kind === 'time');
    const weeks = time?.members.ids.filter((_, at) => {
      const id = time.members.ids[at] as string;
      return !time.members.parentIds.includes(id);
    });
    await services.models.createWorksheet(user, {
      name: SEED_WORKSHEET,
      rowDimensionIds: [...first.dimensionIds],
      slicerDimensionIds: [],
      measureIds: model.document.measures
        .filter((measure) => measure.cubeId === first.id)
        .sort((a, b) => a.displayOrder - b.displayOrder)
        .map((measure) => measure.id),
      horizon: {
        startPeriodId: weeks?.[0] as string,
        endPeriodId: weeks?.[(weeks?.length ?? 1) - 1] as string,
      },
      defaultView: {
        rowDepths: Object.fromEntries(first.dimensionIds.map((id) => [id, 1])),
        timeDepth: 2,
      },
    });
  }
  if (options.attributes === true) {
    await convertToAttributeModel(user, stores);
  }
  return {
    seeded: true,
    scenarios: document.scenarios.length,
    intersections,
    values,
    ...(replaced === undefined ? {} : { replacedModelKey: replaced }),
  };
}
