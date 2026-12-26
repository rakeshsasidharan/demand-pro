import type { ImportReport, ImportType } from '../import';
import type { ImportJobParams, ImportJobStatus } from '../import_jobs/import_job_repository';

/** What happened to one scenario of a value import (design §5.5: atomic per scenario). */
export type ScenarioOutcomeStatus =
  /** Its base is being built or written; `startVersion` says where to look for its commit. */
  | 'running'
  /** The base landed at `version`. */
  | 'committed'
  /** The file changes nothing in the scenario, so nothing was written. */
  | 'unchanged'
  /** Nothing was written for this scenario; `message` says why. */
  | 'failed';

export interface ScenarioProgress {
  /** The scenario code of the file. */
  readonly scenario: string;
  readonly status: ScenarioOutcomeStatus;
  /** The log version read before the first write: a retry looks for the commit from here. */
  readonly startVersion?: number;
  /** The version the base landed at, for `committed`. */
  readonly version?: number;
  readonly message?: string;
  /** Cell counts of this scenario, summed into the report. */
  readonly stats?: Readonly<Record<string, number>>;
}

/** An import job as stored: the `import_job` row of today plus the lease and the progress. */
export interface ImportJobRecord {
  readonly id: string;
  readonly type: ImportType;
  readonly s3Key: string | null;
  readonly params: ImportJobParams;
  readonly status: ImportJobStatus;
  readonly report: ImportReport | null;
  readonly createdBy: string | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
  /** Who runs the job now; set by the claim. */
  readonly leaseOwner: string | null;
  /** Epoch milliseconds the lease lasts to. A running job past it may be claimed again. */
  readonly leaseUntil: number | null;
  /** How many times a runner claimed the job. */
  readonly attempts: number;
  /** One entry per scenario of a value import, sorted by scenario code. */
  readonly progress: readonly ScenarioProgress[];
}

export interface NewImportJob {
  readonly id: string;
  readonly type: ImportType;
  readonly s3Key: string;
  readonly params: ImportJobParams;
  readonly createdBy: string | null;
}

export interface Lease {
  /** Names the runner, so a lease that expired and was claimed again is not renewed by the old one. */
  readonly owner: string;
  readonly ttlMs: number;
}

/** The report of a job holds at most this many issues (design: 200), which keeps the item small. */
export const MAX_REPORT_ISSUES = 200;

/**
 * Import jobs as `JOB#<id>` items of the log table (design §2, §5.5). Every write is
 * conditional, as the protocol's are, so duplicate S3 notifications and a runner that outlived
 * its lease cannot corrupt a job:
 *
 * - `claim` moves a `pending` job, or a `running` job whose lease expired, to `running`;
 * - `renew`, `recordProgress` and `finish` only act for the lease owner of a running job.
 */
export interface ImportJobStore {
  /** Stores a new `pending` job. False when the id exists. */
  create(job: NewImportJob): Promise<ImportJobRecord | undefined>;
  get(id: string): Promise<ImportJobRecord | undefined>;
  /** Takes the job, or returns undefined when it is finished or another runner's lease holds. */
  claim(id: string, lease: Lease): Promise<ImportJobRecord | undefined>;
  /** Extends the lease. False when the owner no longer holds the job. */
  renew(id: string, lease: Lease): Promise<boolean>;
  /** Stores one scenario's progress, replacing its earlier entry. False when the owner lost the job. */
  recordProgress(id: string, owner: string, progress: ScenarioProgress): Promise<boolean>;
  /** Ends the job with its report. False when the owner lost the job. */
  finish(
    id: string,
    owner: string,
    status: 'succeeded' | 'failed',
    report: ImportReport,
  ): Promise<boolean>;
}
