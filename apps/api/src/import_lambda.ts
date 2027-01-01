import type { S3Event } from 'aws-lambda';
import { createDocumentServices } from './document_app';
import { handleImportEvent, type ImportHandlerResult } from './import_jobs/import_handler';
import { S3ImportObjectStore } from './import_jobs/s3_object_store';
import { ImportJobRunner } from './import_pipeline/import_job_runner';
import { ImportPipeline } from './import_pipeline/import_pipeline';
import { storesFromEnvironment } from './aws_stores';

function log(message: string, details: Record<string, unknown>): void {
  console.log(JSON.stringify({ message, ...details }));
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

let runner: ImportJobRunner | undefined;

/** The runner over the table and the data bucket, built once and kept between warm invocations. */
function runnerOf(): ImportJobRunner {
  if (runner === undefined) {
    const stores = storesFromEnvironment();
    if (stores === undefined) {
      throw new Error('Missing required environment variable LOG_TABLE_NAME');
    }
    const services = createDocumentServices(stores);
    runner = new ImportJobRunner({
      jobs: stores.jobs,
      pipeline: new ImportPipeline({
        models: services.models,
        scenarios: services.scenarios,
        machine: services.machine,
        spillDirectory: '/tmp',
        documents: services.attributeModels.documents,
        attributeModel: services.attributeModels,
      }),
      attributeModel: services.attributeModels,
      store: new S3ImportObjectStore(requireEnv('IMPORTS_BUCKET')),
      log,
    });
  }
  return runner;
}

/**
 * Entry point of the `import` Lambda, started by S3 ObjectCreated on `imports/` (tech spec
 * §15.2). It runs the import pipeline over the model document and the scenario logs (design
 * §5.5); a repeated notification is skipped by the job's lease.
 */
export async function handler(event: S3Event): Promise<ImportHandlerResult> {
  const result = await handleImportEvent(event, runnerOf());
  log('import event handled', { ...result });
  return result;
}
