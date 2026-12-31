import { randomUUID } from 'node:crypto';
import type { ImportReport, ImportType } from '../import';
import { storeSource } from '../import_jobs/store_source';
import type { ImportObjectStore } from '../import_jobs/object_store';
import { ModelError } from '../model/errors';
import type { AttributeModelChangeService } from '../model_document/attribute_change_service';
import { importItemsFile } from '../model_document/items_importer';
import type { ImportPipeline } from './import_pipeline';
import type { ImportJobRecord, ImportJobStore, ScenarioProgress } from './job_store';
import { storeValuesSource } from './values_source';

/** How long a claim holds the job without being renewed. A crashed runner is replaced after this. */
export const DEFAULT_LEASE_MS = 60_000;

export interface ImportJobRunnerOptions {
  readonly jobs: ImportJobStore;
  readonly pipeline: ImportPipeline;
  readonly store: ImportObjectStore;
  /**
   * The attribute model (tech spec §4.6): runs `items` imports (main items files, §5) and refuses
   * `members` files once the head is in the attribute format. Without it, `items` jobs fail.
   */
  readonly attributeModel?: AttributeModelChangeService;
  /** Names a runner for the lease. Default: a fresh UUID per run. */
  readonly newOwner?: () => string;
  readonly leaseMs?: number;
  /** How often the lease is renewed while the job runs. Default a third of the lease. */
  readonly renewEveryMs?: number;
  readonly log?: (message: string, details: Record<string, unknown>) => void;
}

export type RunOutcome =
  | { readonly kind: 'skipped'; readonly reason: 'unknown_job' | 'already_started' }
  | { readonly kind: 'finished'; readonly report: ImportReport };

/** The job's lease passed to another runner: this one must stop writing. */
export class LeaseLostError extends Error {
  public constructor(jobId: string) {
    super(`import job ${jobId} was taken over by another runner`);
    this.name = 'LeaseLostError';
  }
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
 * Runs one import job end to end on the new stores. The S3 notification handler and the local
 * upload endpoint call `run` for each delivery; S3 delivers at least once, so `run` must be
 * safe to call again at any time:
 *
 * - a finished job, or one another runner holds under a valid lease, is skipped;
 * - a job whose lease expired (a runner that died) is claimed again and resumed: the scenarios
 *   that landed are found by their commit id and are not written twice (design §5.5).
 *
 * The lease is renewed while the job runs. When a renewal finds the job taken over, the run
 * stops before its next scenario and writes nothing more to the job.
 */
export class ImportJobRunner {
  public constructor(private readonly options: ImportJobRunnerOptions) {}

  public async run(jobId: string): Promise<RunOutcome> {
    const { jobs } = this.options;
    if ((await jobs.get(jobId)) === undefined) {
      return { kind: 'skipped', reason: 'unknown_job' };
    }
    const owner = (this.options.newOwner ?? randomUUID)();
    const leaseMs = this.options.leaseMs ?? DEFAULT_LEASE_MS;
    const job = await jobs.claim(jobId, { owner, ttlMs: leaseMs });
    if (job === undefined) {
      return { kind: 'skipped', reason: 'already_started' };
    }
    const lost = new AbortController();
    const renewal = setInterval(
      () => {
        jobs.renew(jobId, { owner, ttlMs: leaseMs }).then(
          (held) => {
            if (!held) {
              lost.abort(new LeaseLostError(jobId));
            }
          },
          (error: unknown) => {
            // A failed renewal is not a lost lease: the next one may succeed before the lease ends.
            this.options.log?.('lease renewal failed', { jobId, error: describe(error) });
          },
        );
      },
      this.options.renewEveryMs ?? Math.floor(leaseMs / 3),
    );
    renewal.unref();
    try {
      const report = await this.execute(job, owner, lost.signal);
      const stored = await jobs.finish(jobId, owner, report.ok ? 'succeeded' : 'failed', report);
      if (!stored) {
        this.options.log?.('import finished after its lease was taken over', { jobId });
        return { kind: 'skipped', reason: 'already_started' };
      }
      return { kind: 'finished', report };
    } catch (error) {
      if (error instanceof LeaseLostError || lost.signal.aborted) {
        this.options.log?.('import stopped: lease taken over', { jobId });
        return { kind: 'skipped', reason: 'already_started' };
      }
      this.options.log?.('import failed unexpectedly', { jobId, error: describe(error) });
      const report = failedReport(
        job.type,
        'the import stopped because of an internal error; scenarios already written are listed in the job, and uploading the file again applies the rest',
        job.s3Key?.split('/').pop() ?? '',
      );
      await jobs.finish(jobId, owner, 'failed', report);
      return { kind: 'finished', report };
    } finally {
      clearInterval(renewal);
    }
  }

  private async execute(
    job: ImportJobRecord,
    owner: string,
    signal: AbortSignal,
  ): Promise<ImportReport> {
    const { pipeline, store, jobs } = this.options;
    const key = job.s3Key;
    const name = key?.split('/').pop() ?? '';
    const bytes = key === null ? undefined : await store.size(key);
    if (key === null || bytes === undefined) {
      return failedReport(job.type, 'the uploaded file was not found', name);
    }
    const request = {
      jobId: job.id,
      limit: 'lambda',
      signal,
      resume: new Map(job.progress.map((progress) => [progress.scenario, progress])),
      onProgress: async (progress: ScenarioProgress): Promise<void> => {
        if (!(await jobs.recordProgress(job.id, owner, progress))) {
          throw new LeaseLostError(job.id);
        }
      },
      ...(job.createdBy === null ? {} : { user: job.createdBy }),
    } as const;
    const { attributeModel } = this.options;
    if (job.type === 'items') {
      return this.importItems(job, storeSource(store, key, name, bytes), name);
    }
    if (job.type === 'members') {
      if (attributeModel !== undefined && (await attributeModel.documents.isAttributeHead())) {
        return failedReport(
          job.type,
          'the model uses attribute dimensions: import a main items file (type items) instead',
          name,
        );
      }
      return pipeline.importMembers({ members: storeSource(store, key, name, bytes) }, request);
    }
    const cubeCode = job.params.cubeCode;
    if (cubeCode === undefined) {
      return failedReport(job.type, 'the import has no cube', name);
    }
    if (job.type === 'values') {
      return pipeline.importValues(cubeCode, storeValuesSource(store, key, name, bytes), request);
    }
    if (job.type === 'holds') {
      return pipeline.importHolds(cubeCode, storeValuesSource(store, key, name, bytes), request);
    }
    return pipeline.importIntersections(cubeCode, storeSource(store, key, name, bytes), request);
  }

  /**
   * A main items file (tech spec §5, D29) into the dimension the job names. A file with problems
   * changes nothing and its report lists them; a refused change (D16, a model in the tree
   * format, an unknown dimension) fails the job with the reason.
   */
  private async importItems(
    job: ImportJobRecord,
    source: ReturnType<typeof storeSource>,
    name: string,
  ): Promise<ImportReport> {
    const { attributeModel } = this.options;
    const dimensionCode = job.params.dimensionCode;
    if (dimensionCode === undefined) {
      return failedReport(job.type, 'the import has no dimension', name);
    }
    if (attributeModel === undefined) {
      return failedReport(job.type, 'this environment does not import main items files', name);
    }
    try {
      return await importItemsFile(
        attributeModel,
        job.createdBy ?? 'import',
        dimensionCode,
        source,
      );
    } catch (error) {
      if (error instanceof ModelError) {
        return failedReport(job.type, error.message, name);
      }
      throw error;
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
