import type pg from 'pg';
import { loadCube, runIntersectionsImport } from './intersections_import';
import { runMembersImport, type MembersFiles } from './members_import';
import {
  DEFAULT_MAX_ISSUES,
  ImportError,
  IssueLog,
  type ImportReport,
  type ImportType,
} from './report';
import { type CsvSource } from './source';
import { runValuesImport } from './values_import';

/** The import Lambda stops after 15 minutes (tech spec §15.2); keep a margin for the cold start and report. */
export const LAMBDA_BUDGET_SECONDS = 13 * 60;
/** A deliberately low sustained rate, so a file that passes the pre-check finishes in time. */
export const LAMBDA_BYTES_PER_SECOND = 1024 * 1024;
export const LAMBDA_MAX_BYTES = LAMBDA_BUDGET_SECONDS * LAMBDA_BYTES_PER_SECOND;

export interface ImportOptions {
  /** Who runs the import; recorded on values and in the audit trail. */
  readonly user?: string;
  /** An `import_job` row to keep up to date (started, then succeeded or failed with the report). */
  readonly jobId?: string;
  readonly maxIssues?: number;
  /** `lambda` rejects files that cannot finish within the 15-minute limit; the CLI uses `none`. */
  readonly limit?: 'lambda' | 'none';
}

/** Answers whether files fit the Lambda limit, so callers can say so before uploading or starting. */
export function checkImportSize(sources: readonly CsvSource[]): {
  fits: boolean;
  bytes: number;
  estimatedSeconds: number;
  maxBytes: number;
} {
  const bytes = sources.reduce((total, source) => total + source.bytes, 0);
  return {
    fits: bytes <= LAMBDA_MAX_BYTES,
    bytes,
    estimatedSeconds: Math.ceil(bytes / LAMBDA_BYTES_PER_SECOND),
    maxBytes: LAMBDA_MAX_BYTES,
  };
}

interface Outcome {
  readonly stats: Record<string, number>;
  readonly changed: boolean;
  readonly scenarioVersions?: Record<string, number>;
}

/**
 * The import service shared by the CLI (tools/importer) and the import Lambda. Each import
 * stages the file with COPY, validates it, and merges in one transaction. Any validation issue
 * rolls everything back and is reported with row numbers (capped), so a bad file changes nothing.
 */
export class ImportService {
  public constructor(private readonly pool: pg.Pool) {}

  public importMembers(files: MembersFiles, options: ImportOptions = {}): Promise<ImportReport> {
    return this.run(
      'members',
      [files.members, ...(files.levels ? [files.levels] : [])],
      options,
      (client, log) => runMembersImport(client, files, log),
    );
  }

  public importIntersections(
    cubeCode: string,
    source: CsvSource,
    options: ImportOptions = {},
  ): Promise<ImportReport> {
    return this.run('intersections', [source], options, async (client, log) =>
      runIntersectionsImport(client, await loadCube(client, cubeCode), source, log),
    );
  }

  public importValues(
    cubeCode: string,
    source: CsvSource,
    options: ImportOptions = {},
  ): Promise<ImportReport> {
    return this.run('values', [source], options, async (client, log) =>
      runValuesImport(client, await loadCube(client, cubeCode), source, log, {
        user: options.user,
      }),
    );
  }

  private async run(
    type: ImportType,
    sources: readonly CsvSource[],
    options: ImportOptions,
    work: (client: pg.PoolClient, log: IssueLog) => Promise<Outcome>,
  ): Promise<ImportReport> {
    const started = Date.now();
    const log = new IssueLog(options.maxIssues ?? DEFAULT_MAX_ISSUES);
    const finish = (outcome: Outcome | undefined, ok: boolean): ImportReport => ({
      type,
      ok,
      issues: log.issues,
      totalIssues: log.total,
      truncated: log.truncated,
      stats: outcome?.stats ?? {},
      ...(outcome?.scenarioVersions !== undefined && ok
        ? { scenarioVersions: outcome.scenarioVersions }
        : {}),
      durationMs: Date.now() - started,
    });

    if ((options.limit ?? 'none') === 'lambda') {
      const size = checkImportSize(sources);
      if (!size.fits) {
        const mib = Math.round(size.bytes / (1024 * 1024));
        const maxMib = Math.round(size.maxBytes / (1024 * 1024));
        log.add({
          file: sources[0]?.name ?? '',
          row: 0,
          reason: `the files total ${mib} MiB, over the ${maxMib} MiB that fits the 15-minute import limit: split them or run the importer CLI`,
        });
        const report = finish(undefined, false);
        await this.finishJob(options.jobId, report);
        return report;
      }
    }

    await this.startJob(options.jobId);
    const client = await this.pool.connect();
    let outcome: Outcome | undefined;
    try {
      await client.query('BEGIN');
      try {
        outcome = await work(client, log);
        if (log.hasIssues) {
          await client.query('ROLLBACK');
        } else {
          if (outcome.changed) {
            await client.query(
              `INSERT INTO model_version (id, version) VALUES (1, 1)
               ON CONFLICT (id) DO UPDATE SET version = model_version.version + 1`,
            );
          }
          await client.query('COMMIT');
        }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    } catch (error) {
      const report = this.failureReport(type, log, error, started);
      await this.finishJob(options.jobId, report);
      if (error instanceof ImportError || isDataError(error)) {
        return report;
      }
      throw error;
    } finally {
      client.release();
    }
    const report = finish(outcome, !log.hasIssues);
    await this.finishJob(options.jobId, report);
    return report;
  }

  /** Data the database itself refused: a trigger or constraint the validation did not foresee. */
  private failureReport(
    type: ImportType,
    log: IssueLog,
    error: unknown,
    started: number,
  ): ImportReport {
    if (error instanceof ImportError || isDataError(error)) {
      log.add({
        file: '',
        row: 0,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    return {
      type,
      ok: false,
      issues: log.issues,
      totalIssues: log.total,
      truncated: log.truncated,
      stats: {},
      durationMs: Date.now() - started,
    };
  }

  private async startJob(jobId: string | undefined): Promise<void> {
    if (jobId !== undefined) {
      await this.pool.query(
        `UPDATE import_job SET status = 'running', started_at = now() WHERE id = $1`,
        [jobId],
      );
    }
  }

  private async finishJob(jobId: string | undefined, report: ImportReport): Promise<void> {
    if (jobId !== undefined) {
      await this.pool.query(
        `UPDATE import_job SET status = $2, report = $3::jsonb, finished_at = now() WHERE id = $1`,
        [jobId, report.ok ? 'succeeded' : 'failed', JSON.stringify(report)],
      );
    }
  }
}

/** Postgres integrity errors (class 23: constraints, triggers raising check_violation) are data problems. */
function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('23');
}
