#!/usr/bin/env -S node --import tsx
import { storesFromEnvironment } from '@demandpro/api/aws_stores';
import {
  AttributeModelChangeService,
  importAttributeValuesFile,
  importItemsFile,
} from '@demandpro/api/attribute_admin';
import { createDocumentServices } from '@demandpro/api/document_app';
import { scenarioCountSource } from '@demandpro/api/cube';
import { ImportPipeline } from '@demandpro/api/import_pipeline';
import { execute, parseCommand, UsageError, USAGE } from './run';

/** `pnpm --filter @demandpro/importer import <command> ...`: see USAGE for the commands. */
const argv = process.argv.slice(2);
if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(argv.length === 0 ? 1 : 0);
}

let parsed;
try {
  parsed = parseCommand(argv);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
  process.exit(error instanceof UsageError || error instanceof TypeError ? 2 : 1);
}

const stores = storesFromEnvironment();
if (stores === undefined) {
  process.stderr.write('Set LOG_TABLE_NAME and DATA_BUCKET (and AWS credentials).\n');
  process.exit(2);
}
const services = createDocumentServices(stores);
try {
  const pipeline = new ImportPipeline({
    models: services.models,
    scenarios: services.scenarios,
    machine: services.machine,
    documents: services.attributeModels.documents,
    attributeModel: services.attributeModels,
  });
  const attributes = new AttributeModelChangeService({
    log: stores.log,
    blobs: stores.blobs,
    countSource: scenarioCountSource,
  });
  const result = await execute(parsed, {
    importMembers: (files, request) => pipeline.importMembers(files, request),
    importItems: (dimension, source, request) =>
      importItemsFile(attributes, request.user ?? 'importer', dimension, source, request.maxIssues),
    importAttributeValues: (dimension, attribute, source, request) =>
      importAttributeValuesFile(
        attributes,
        request.user ?? 'importer',
        dimension,
        attribute,
        source,
        request.maxIssues,
      ),
    importIntersections: (cube, source, request) =>
      pipeline.importIntersections(cube, source, request),
    importValues: (cube, source, request) => pipeline.importValues(cube, source, request),
    importHolds: (cube, source, request) => pipeline.importHolds(cube, source, request),
  });
  process.stdout.write(`${result.output.join('\n')}\n`);
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
