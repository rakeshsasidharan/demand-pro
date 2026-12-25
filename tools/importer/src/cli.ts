#!/usr/bin/env -S node --import tsx
import { storesFromEnvironment } from '@demandpro/api/aws_stores';
import { createDocumentServices } from '@demandpro/api/document_app';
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
  const result = await execute(
    parsed,
    new ImportPipeline({
      models: services.models,
      scenarios: services.scenarios,
      machine: services.machine,
    }),
  );
  process.stdout.write(`${result.output.join('\n')}\n`);
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
