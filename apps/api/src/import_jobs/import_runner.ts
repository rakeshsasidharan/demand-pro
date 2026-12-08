import { PassThrough } from 'node:stream';
import { ImportService, type CsvSource, type ImportReport, type ImportType } from '../import';
import type { ImportJob, ImportJobs } from './import_job_repository';
import type { ImportObjectStore } from './object_store';

export interface ImportRunnerOptions {
  readonly service: ImportService;
  readonly jobs: ImportJobs;
  readonly store: ImportObjectStore;
  /**
   * Called after an import that changed data has committed, so a fresh cube snapshot can be
   * written (tech spec §15.2). A failure is logged and never fails the import, because the
   * data is already saved and snapshots can always be rebuilt from Postgres.
   */
  readonly afterImport?: (job: ImportJob, report: ImportReport) => Promise<void>;
  readonly log?: (message: string, details: Record<string, unknown>) => void;
}

export type RunOutcome =
  | { readonly kind: 'skipped'; readonly reason: 'unknown_job' | 'already_started' }
  | { readonly kind: 'finished'; readonly report: ImportReport };

/** A CSV source that reads an object from the store without loading it into memory. */
export function storeSource(
  store: ImportObjectStore,
  key: string,
  name: string,
  bytes: number,
): CsvSource {
  return {
    name,
    bytes,
    open: () => {
      const out = new PassThrough({ encoding: 'utf8' });
      store.open(key).then(
        (body) => {
          body.on('error', (error) => out.destroy(error));
          body.pipe(out);
        },
        (error: unknown) => out.destroy(error instanceof Error ? error : new Error(String(error))),
      );
      return out;
    },
  };
}

function failedReport(type: ImportType, reason: string, file: string): ImportReport {
  return {
    type,
    ok: false,
    issues: [{ file, row: 0, reason }],
    totalIssues: 1,
    truncated: false,
    stats: {},
    durationMs: 0,
  };
}

/**
 * Runs one `import_job` end to end. The import Lambda calls it for each S3 notification and
 * the local upload endpoint calls it after a file has been written, so both use the same path.
 */
export class ImportRunner {
  public constructor(private readonly options: ImportRunnerOptions) {}

  public async run(jobId: string): Promise<RunOutcome> {
    const { jobs, store } = this.options;
    const existing = await jobs.get(jobId);
    if (existing === undefined) {
      return { kind: 'skipped', reason: 'unknown_job' };
    }
    const job = await jobs.claim(jobId);
    if (job === undefined) {
      return { kind: 'skipped', reason: 'already_started' };
    }
    const key = job.s3Key;
    const fileName = key?.split('/').pop() ?? '';
    try {
      const bytes = key === null ? undefined : await store.size(key);
      if (key === null || bytes === undefined) {
        const report = failedReport(job.type, 'the uploaded file was not found', fileName);
        await jobs.fail(job.id, report);
        return { kind: 'finished', report };
      }
      const source = storeSource(store, key, fileName, bytes);
      const report = await this.execute(job, source);
      if (report.ok) {
        await this.publishSnapshot(job, report);
      }
      return { kind: 'finished', report };
    } catch (error) {
      this.options.log?.('import failed unexpectedly', {
        jobId: job.id,
        error: error instanceof Error ? error.message : String(error),
      });
      const report = failedReport(
        job.type,
        'the import stopped because of an internal error; nothing was saved, so it can be uploaded again',
        fileName,
      );
      await jobs.fail(job.id, report);
      return { kind: 'finished', report };
    }
  }

  private execute(job: ImportJob, source: CsvSource): Promise<ImportReport> {
    const options = {
      jobId: job.id,
      limit: 'lambda',
      ...(job.createdBy === null ? {} : { user: job.createdBy }),
    } as const;
    const { service } = this.options;
    switch (job.type) {
      case 'members':
        return service.importMembers({ members: source }, options);
      case 'intersections':
      case 'values': {
        const cubeCode = job.params.cubeCode;
        if (cubeCode === undefined) {
          return Promise.resolve(failedReport(job.type, 'the import has no cube', source.name));
        }
        return job.type === 'values'
          ? service.importValues(cubeCode, source, options)
          : service.importIntersections(cubeCode, source, options);
      }
    }
  }

  private async publishSnapshot(job: ImportJob, report: ImportReport): Promise<void> {
    const { afterImport, log } = this.options;
    if (afterImport === undefined) {
      return;
    }
    try {
      await afterImport(job, report);
    } catch (error) {
      log?.('snapshot after import failed', {
        jobId: job.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
