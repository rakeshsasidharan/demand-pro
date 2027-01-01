import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDocumentServices, type DocumentStores } from '../document_app';
import { textSource } from '../import';
import { csvRow, parseCsvLine } from '../import/csv';
import { ImportPipeline } from '../import_pipeline/import_pipeline';
import { textValuesSource } from '../import_pipeline/values_source';
import type { AttributeModelChangeService } from '../model_document/attribute_change_service';
import {
  ATTRIBUTE_MODEL_POLICY,
  decodeAnyDocument,
  encodeAttributeDocument,
  type StandardAttributeDimension,
} from '../model_document/attribute_document';
import { modelDocumentKey } from '../model_document/document';
import { importItemsFile } from '../model_document/items_importer';
import { validateAttributeDocument } from '../model_document/validate_attribute_document';
import { attributeDocumentFromCsv } from './csv_model';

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
}

function fail(what: string, issues: ReadonlyArray<{ file: string; row: number; reason: string }>) {
  const first = issues[0];
  return new Error(
    `the ${what} did not import: ${first?.file ?? ''} row ${String(first?.row ?? 0)}: ${first?.reason ?? 'unknown'}`,
  );
}

/**
 * The value lists of the attributes cut from levels: `attribute_values.csv` holds the value
 * lists of every attribute, and each list is imported as the attribute value file of tech spec §5
 * (`code,description`). It runs before the main items files, which only name values the lists
 * have (#264). Without the file the lists hold `-` alone, so the items files can only be blank.
 */
export async function importValueLists(
  service: AttributeModelChangeService,
  user: string,
  directory: string,
): Promise<void> {
  const file = 'attribute_values.csv';
  if (!existsSync(join(directory, file))) {
    return;
  }
  const lists = new Map<string, { dimension: string; attribute: string; lines: string[] }>();
  const [, ...lines] = (await readFile(join(directory, file), 'utf8')).split('\n');
  for (const line of lines.filter((text) => text.trim() !== '')) {
    const [dimension = '', attribute = '', code = '', description = ''] = parseCsvLine(line);
    const key = `${dimension}|${attribute}`;
    const list = lists.get(key) ?? { dimension, attribute, lines: [] };
    list.lines.push(csvRow([code, description]));
    lists.set(key, list);
  }
  const { document } = await service.current();
  for (const list of lists.values()) {
    const dimension = document.dimensions.find(
      (candidate): candidate is StandardAttributeDimension =>
        candidate.kind === 'standard' && candidate.code === list.dimension,
    );
    const attribute = dimension?.attributes.find((candidate) => candidate.code === list.attribute);
    if (dimension === undefined || attribute === undefined) {
      throw new Error(
        `${file}: attribute ${list.attribute} of dimension ${list.dimension} does not exist`,
      );
    }
    const { data } = await service.importAttributeValues(
      user,
      dimension.id,
      attribute.id,
      `code,description\n${list.lines.join('\n')}\n`,
      file,
    );
    if (data.issues.length > 0) {
      throw fail(`${list.dimension} ${list.attribute} values`, data.issues);
    }
  }
}

/**
 * Writes the demo model into an empty environment (design §19.2) in the attribute format (tech
 * spec §4.6): the model document of a datagen fixture (time, dimensions and their attributes,
 * cubes, measures, scenarios, and a worksheet over the first cube), then each dimension's main
 * items file, the intersections and the values through the same import pipeline the admin pages
 * use. Locally the stores are in memory; in dev they are the table and the data bucket. It does
 * nothing when the environment already has a model, so it is safe to run again, unless `replace`
 * asks it to put the fixture in as a new model version.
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
  const stored = replaced === undefined ? undefined : await stores.blobs.get(replaced);
  if (replaced !== undefined && stored === undefined) {
    throw new Error(`the model document ${replaced} is missing`);
  }
  const previous =
    replaced === undefined || stored === undefined
      ? undefined
      : await decodeAnyDocument(replaced, stored, ATTRIBUTE_MODEL_POLICY);
  const user = options.user ?? 'seed';
  const directory = options.directory;
  const version = head.version + 1;
  const document = { ...attributeDocumentFromCsv(directory, previous), modelVersion: version };
  validateAttributeDocument(document);
  const modelKey = modelDocumentKey(`seed-${randomUUID()}`);
  await stores.blobs.putIfAbsent(modelKey, await encodeAttributeDocument(document));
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
    documents: services.attributeModels.documents,
    attributeModel: services.attributeModels,
    spillDirectory: options.spillDirectory ?? tmpdir(),
  });
  const text = (file: string): Promise<string> => readFile(join(directory, file), 'utf8');
  let jobs = 0;
  const request = () => ({ jobId: `seed-${randomUUID()}-${String((jobs += 1))}`, user });

  // The value lists come first: a main items file only names values the lists already have.
  await importValueLists(services.attributeModels, user, directory);
  for (const dimension of document.dimensions) {
    if (dimension.kind !== 'standard') {
      continue;
    }
    const file = `items_${dimension.code.toLowerCase()}.csv`;
    const report = await importItemsFile(
      services.attributeModels,
      user,
      dimension.code,
      textSource(file, await text(file)),
    );
    if (report.issues.length > 0) {
      throw fail(`${dimension.code} main items`, report.issues);
    }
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
  return {
    seeded: true,
    scenarios: document.scenarios.length,
    intersections,
    values,
    ...(replaced === undefined ? {} : { replacedModelKey: replaced }),
  };
}
