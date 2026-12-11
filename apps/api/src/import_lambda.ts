import type { S3Event } from 'aws-lambda';
import type pg from 'pg';
import { createIamPool, readIamDatabaseConfig } from './db/iam_pool';
import { ImportService } from './import';
import { handleImportEvent, type ImportHandlerResult } from './import_jobs/import_handler';
import { ImportJobRepository } from './import_jobs/import_job_repository';
import { ImportRunner } from './import_jobs/import_runner';
import { S3ImportObjectStore } from './import_jobs/s3_object_store';

let pool: pg.Pool | undefined;

function log(message: string, details: Record<string, unknown>): void {
  console.log(JSON.stringify({ message, ...details }));
}

function requireBucket(): string {
  const bucket = process.env['IMPORTS_BUCKET'];
  if (bucket === undefined || bucket === '') {
    throw new Error('Missing required environment variable IMPORTS_BUCKET');
  }
  return bucket;
}

/**
 * Entry point of the `import` Lambda, started by S3 ObjectCreated on `imports/` (tech spec
 * §15.2). The pool is kept between warm invocations; its idle timeout releases connections so
 * Aurora can pause.
 */
export async function handler(event: S3Event): Promise<ImportHandlerResult> {
  pool ??= createIamPool(
    readIamDatabaseConfig(),
    new URL('./rds_global_bundle.pem', import.meta.url),
  );
  const runner = new ImportRunner({
    service: new ImportService(pool),
    jobs: new ImportJobRepository(pool),
    store: new S3ImportObjectStore(requireBucket()),
    log,
  });
  const result = await handleImportEvent(event, runner);
  log('import event handled', { ...result });
  return result;
}
