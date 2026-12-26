import type { ImportJobStore } from '../import_pipeline/job_store';
import type { ImportJob, ImportJobs } from './import_job_repository';

/** What the import routes need of the jobs, over the job store of the log table (design §2). */
export class StoreImportJobs implements Pick<ImportJobs, 'create' | 'get'> {
  public constructor(private readonly store: ImportJobStore) {}

  public async create(input: Parameters<ImportJobs['create']>[0]): Promise<ImportJob> {
    const job = await this.store.create(input);
    if (job === undefined) {
      throw new Error(`import job ${input.id} already exists`);
    }
    return job;
  }

  public get(id: string): Promise<ImportJob | undefined> {
    return this.store.get(id);
  }
}
