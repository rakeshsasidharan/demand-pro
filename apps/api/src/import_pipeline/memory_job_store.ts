import {
  type ImportJobRecord,
  type ImportJobStore,
  type Lease,
  type NewImportJob,
  type ScenarioProgress,
} from './job_store';
import type { ImportReport } from '../import';

/** The reference implementation of {@link ImportJobStore}: the same rules as the DynamoDB one, in memory. */
export class MemoryImportJobStore implements ImportJobStore {
  private readonly jobs = new Map<string, ImportJobRecord>();

  public constructor(private readonly now: () => number = Date.now) {}

  public create(job: NewImportJob): Promise<ImportJobRecord | undefined> {
    if (this.jobs.has(job.id)) {
      return Promise.resolve(undefined);
    }
    const record: ImportJobRecord = {
      ...job,
      status: 'pending',
      report: null,
      createdAt: new Date(this.now()),
      startedAt: null,
      finishedAt: null,
      leaseOwner: null,
      leaseUntil: null,
      attempts: 0,
      progress: [],
    };
    this.jobs.set(job.id, record);
    return Promise.resolve(record);
  }

  public get(id: string): Promise<ImportJobRecord | undefined> {
    return Promise.resolve(this.jobs.get(id));
  }

  public claim(id: string, lease: Lease): Promise<ImportJobRecord | undefined> {
    const job = this.jobs.get(id);
    const now = this.now();
    const claimable =
      job !== undefined &&
      (job.status === 'pending' || (job.status === 'running' && (job.leaseUntil ?? 0) < now));
    if (!claimable) {
      return Promise.resolve(undefined);
    }
    const claimed: ImportJobRecord = {
      ...job,
      status: 'running',
      startedAt: job.startedAt ?? new Date(now),
      leaseOwner: lease.owner,
      leaseUntil: now + lease.ttlMs,
      attempts: job.attempts + 1,
    };
    this.jobs.set(id, claimed);
    return Promise.resolve(claimed);
  }

  public renew(id: string, lease: Lease): Promise<boolean> {
    const job = this.held(id, lease.owner);
    if (job === undefined) {
      return Promise.resolve(false);
    }
    this.jobs.set(id, { ...job, leaseUntil: this.now() + lease.ttlMs });
    return Promise.resolve(true);
  }

  public recordProgress(id: string, owner: string, progress: ScenarioProgress): Promise<boolean> {
    const job = this.held(id, owner);
    if (job === undefined) {
      return Promise.resolve(false);
    }
    const others = job.progress.filter((entry) => entry.scenario !== progress.scenario);
    this.jobs.set(id, {
      ...job,
      progress: [...others, progress].sort((a, b) => (a.scenario < b.scenario ? -1 : 1)),
    });
    return Promise.resolve(true);
  }

  public finish(
    id: string,
    owner: string,
    status: 'succeeded' | 'failed',
    report: ImportReport,
  ): Promise<boolean> {
    const job = this.held(id, owner);
    if (job === undefined) {
      return Promise.resolve(false);
    }
    this.jobs.set(id, {
      ...job,
      status,
      report,
      finishedAt: new Date(this.now()),
      leaseUntil: null,
    });
    return Promise.resolve(true);
  }

  /** The job when `owner` holds it: running, and claimed by `owner`. */
  private held(id: string, owner: string): ImportJobRecord | undefined {
    const job = this.jobs.get(id);
    return job?.status === 'running' && job.leaseOwner === owner ? job : undefined;
  }
}
