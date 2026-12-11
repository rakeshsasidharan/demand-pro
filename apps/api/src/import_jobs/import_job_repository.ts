import type pg from 'pg';
import type { ImportReport, ImportType } from '../import';

export type ImportJobStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface ImportJobParams {
  readonly cubeCode?: string;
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

interface Row {
  id: string;
  type: ImportType;
  s3_key: string | null;
  params: ImportJobParams | null;
  status: ImportJobStatus;
  report: ImportReport | null;
  created_by: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

const COLUMNS =
  'id, type, s3_key, params, status, report, created_by, created_at, started_at, finished_at';

function toJob(row: Row): ImportJob {
  return {
    id: row.id,
    type: row.type,
    s3Key: row.s3_key,
    params: row.params ?? {},
    status: row.status,
    report: row.report,
    createdBy: row.created_by,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/** What the routes and the runner need from the job table; tests substitute an in-memory one. */
export interface ImportJobs {
  create(input: {
    readonly id: string;
    readonly type: ImportType;
    readonly s3Key: string;
    readonly params: ImportJobParams;
    readonly createdBy: string | null;
  }): Promise<ImportJob>;
  get(id: string): Promise<ImportJob | undefined>;
  claim(id: string): Promise<ImportJob | undefined>;
  fail(id: string, report: ImportReport): Promise<void>;
}

/** Reads and writes `import_job` rows. The import service itself updates progress and the report. */
export class ImportJobRepository implements ImportJobs {
  private readonly resolvePool: () => pg.Pool;

  /** Takes a pool, or a function that creates it on first use (so a Lambda that never touches imports never connects). */
  public constructor(pool: pg.Pool | (() => pg.Pool)) {
    this.resolvePool = typeof pool === 'function' ? pool : () => pool;
  }

  private get pool(): pg.Pool {
    return this.resolvePool();
  }

  public async create(input: {
    readonly id: string;
    readonly type: ImportType;
    readonly s3Key: string;
    readonly params: ImportJobParams;
    readonly createdBy: string | null;
  }): Promise<ImportJob> {
    const result = await this.pool.query<Row>(
      `INSERT INTO import_job (id, type, s3_key, params, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING ${COLUMNS}`,
      [input.id, input.type, input.s3Key, JSON.stringify(input.params), input.createdBy],
    );
    return toJob(result.rows[0] as Row);
  }

  public async get(id: string): Promise<ImportJob | undefined> {
    const result = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM import_job WHERE id = $1`, [
      id,
    ]);
    return result.rows[0] === undefined ? undefined : toJob(result.rows[0]);
  }

  /**
   * Moves a pending job to running. Only one caller wins, so a duplicate S3 notification (S3
   * delivers at least once) never runs the same import twice. Returns undefined for the others.
   */
  public async claim(id: string): Promise<ImportJob | undefined> {
    const result = await this.pool.query<Row>(
      `UPDATE import_job SET status = 'running', started_at = now()
       WHERE id = $1 AND status = 'pending' RETURNING ${COLUMNS}`,
      [id],
    );
    return result.rows[0] === undefined ? undefined : toJob(result.rows[0]);
  }

  public async fail(id: string, report: ImportReport): Promise<void> {
    await this.pool.query(
      `UPDATE import_job SET status = 'failed', report = $2::jsonb, finished_at = now()
       WHERE id = $1`,
      [id, JSON.stringify(report)],
    );
  }
}
