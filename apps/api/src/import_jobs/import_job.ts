import type { ImportReport, ImportType } from '../import';

export type ImportJobStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface ImportJobParams {
  /** The cube of an intersections, values or holds file. */
  readonly cubeCode?: string;
  /** The dimension of a main items file (`items`, tech spec §5). */
  readonly dimensionCode?: string;
}

export interface ImportJob {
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
}

/** What the import routes need of the jobs; the job store of the log table provides it. */
export interface ImportJobs {
  create(input: {
    readonly id: string;
    readonly type: ImportType;
    readonly s3Key: string;
    readonly params: ImportJobParams;
    readonly createdBy: string | null;
  }): Promise<ImportJob>;
  get(id: string): Promise<ImportJob | undefined>;
}
