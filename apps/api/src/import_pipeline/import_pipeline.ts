import type { ScenarioCubesMachine } from '../cube';
import type { LogEntry } from '../event_log/log_types';
import { CellRequestError } from '../cells/errors';
import type { ScenarioAccess } from '../cells/scenario_registry';
import {
  DEFAULT_MAX_ISSUES,
  ImportError,
  LAMBDA_MAX_BYTES,
  type CsvSource,
  type ImportReport,
  type ImportType,
  type ScenarioOutcome,
} from '../import';
import { IssueLog } from '../import/report';
import { ModelError } from '../model/errors';
import type { Mutated } from '../model/service_types';
import type { DocumentChange } from '../model_document/document_change';
import type { AttributeModelChangeService } from '../model_document/attribute_change_service';
import { isAttributeDocument } from '../model_document/attribute_document';
import type { HeadDocuments, LoadedModel } from '../model_document/loaded_model';
import {
  attributeCubeDimensionCodes,
  planAttributeIntersectionsImport,
  requireAttributeCube,
} from './attribute_intersections';
import {
  cubeDimensionCodes,
  ImportRejectedError,
  planIntersectionsImport,
  planMembersImport,
  requireCube,
} from './document_imports';
import { readIntersectionRows, readLevelRows, readMemberRows } from './document_rows';
import type { ScenarioProgress } from './job_store';
import {
  mergeHolds,
  mergeScenario,
  ImportFileChangedError,
  ImportModelChangedError,
  readScenarioCells,
} from './values_merge';
import { scanValuesFile, type ScenarioLines, type ValuesPlan } from './values_scan';
import type { ValuesFileSource } from './values_source';
import { attributeValuesTarget, treeValuesTarget, type ValuesTarget } from './values_target';

/** What the pipeline needs of the model: read the head, and apply a change computed from it. */
export interface PipelineModels {
  current(): Promise<LoadedModel>;
  apply<T>(actor: string, compute: (model: LoadedModel) => DocumentChange<T>): Promise<Mutated<T>>;
}

/** What the pipeline needs of the scenarios: the replica commit, and the look for a landed commit. */
export interface PipelineScenarios extends ScenarioAccess {
  findCommit(
    scenarioId: string,
    commitId: string,
    fromVersion: number,
  ): Promise<LogEntry | undefined>;
}

export interface ImportPipelineOptions {
  readonly models: PipelineModels;
  readonly scenarios: PipelineScenarios;
  readonly machine: ScenarioCubesMachine;
  /**
   * The head document in either format. With it, values and holds files import into a model in
   * the attribute format too (tech spec §4.6); without it only the tree model is read.
   */
  readonly documents?: Pick<HeadDocuments, 'current'>;
  /**
   * The changes of the attribute model. With `documents`, an intersections file imports into a
   * model in the attribute format too, by main item codes; without it, that import is refused.
   */
  readonly attributeModel?: Pick<AttributeModelChangeService, 'run'>;
  /** Where interleaved files are split (`/tmp` on Lambda). Default: the system temp directory. */
  readonly spillDirectory?: string;
  /** Byte ranges one scenario may have before it is split to disk. Default 64 (design §15.3). */
  readonly maxRanges?: number;
  readonly now?: () => number;
}

/** What every import takes besides its files. */
export interface ImportRequest {
  /** Names the job: scenario commit ids are `import:<jobId>:<scenario>`. */
  readonly jobId: string;
  /** Who runs the import; recorded on the log entries and the model change. */
  readonly user?: string;
  readonly maxIssues?: number;
  /** `lambda` rejects files that cannot finish within the 15-minute limit; the CLI uses `none`. */
  readonly limit?: 'lambda' | 'none';
  /** The scenarios an earlier run of this job finished or started, by scenario code. */
  readonly resume?: ReadonlyMap<string, ScenarioProgress>;
  /** Called when a scenario starts and when it ends, to store the progress on the job. */
  readonly onProgress?: (progress: ScenarioProgress) => Promise<void>;
  /** Aborted when the job lost its lease: the import stops before its next scenario. */
  readonly signal?: AbortSignal;
}

const CELL_STATS = [
  'cellsInFile',
  'cellsCreated',
  'cellsUpdated',
  'cellsUnchanged',
  'closedPeriodCellsWritten',
  'holdsCreated',
  'holdsUnchanged',
] as const;

/** The two imports that read a values-shaped file and commit one base per scenario. */
type CellsImport = 'values' | 'holds';

/** The size check of today: files past the Lambda's 15 minutes are refused before they are read. */
function sizeIssue(files: ReadonlyArray<{ name: string; bytes: number }>): string | undefined {
  const bytes = files.reduce((total, file) => total + file.bytes, 0);
  if (bytes <= LAMBDA_MAX_BYTES) {
    return undefined;
  }
  const mib = Math.round(bytes / (1024 * 1024));
  const maxMib = Math.round(LAMBDA_MAX_BYTES / (1024 * 1024));
  return `the files total ${mib} MiB, over the ${maxMib} MiB that fits the 15-minute import limit: split them or run the importer CLI`;
}

/**
 * The imports on the new stores (design §5.5, §15.3): values become one `base` commit per
 * scenario, members and intersections one model change each. The reports have the shape of the
 * SQL based import's, plus one outcome per scenario for value imports.
 */
export class ImportPipeline {
  public constructor(private readonly options: ImportPipelineOptions) {}

  public importValues(
    cubeCode: string,
    source: ValuesFileSource,
    request: ImportRequest,
  ): Promise<ImportReport> {
    return this.importCells('values', cubeCode, source, request);
  }

  /**
   * Holds of a cube (#183): the file has the layout of a values file, `1` marks a held cell and an
   * empty cell leaves the hold as it is. Like values, it commits one base per scenario.
   */
  public importHolds(
    cubeCode: string,
    source: ValuesFileSource,
    request: ImportRequest,
  ): Promise<ImportReport> {
    return this.importCells('holds', cubeCode, source, request);
  }

  private async importCells(
    kind: CellsImport,
    cubeCode: string,
    source: ValuesFileSource,
    request: ImportRequest,
  ): Promise<ImportReport> {
    const started = this.now();
    const log = new IssueLog(request.maxIssues ?? DEFAULT_MAX_ISSUES);
    const finish = report(kind, log, started, () => this.now());
    const tooLarge = request.limit === 'lambda' ? sizeIssue([source]) : undefined;
    if (tooLarge !== undefined) {
      log.add({ file: source.name, row: 0, reason: tooLarge });
      return finish({});
    }
    let plan: ValuesPlan | undefined;
    try {
      const scanned = await scanValuesFile(await this.valuesTarget(cubeCode), source, log, {
        ...(this.options.spillDirectory === undefined
          ? {}
          : { spillDirectory: this.options.spillDirectory }),
        ...(this.options.maxRanges === undefined ? {} : { maxRanges: this.options.maxRanges }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(kind === 'holds' ? { holds: true } : {}),
      });
      plan = scanned.plan;
      if (plan === undefined) {
        return finish(scanned.stats);
      }
      return await this.commitScenarios(kind, plan, scanned.stats, log, request, finish);
    } catch (error) {
      if (error instanceof ImportError) {
        log.add({ file: '', row: 0, reason: error.message });
        return finish({});
      }
      throw error;
    } finally {
      await plan?.dispose();
    }
  }

  /**
   * The cube a values or holds file goes into, on the head model: by main item codes when the
   * head is in the attribute format, by leaf member codes on the tree model.
   */
  private async valuesTarget(cubeCode: string): Promise<ValuesTarget> {
    const head = await this.options.documents?.current();
    if (head !== undefined && isAttributeDocument(head.document)) {
      return attributeValuesTarget(head.document, cubeCode);
    }
    return treeValuesTarget(await this.options.models.current(), cubeCode);
  }

  public async importMembers(
    files: { readonly levels?: CsvSource; readonly members: CsvSource },
    request: ImportRequest,
  ): Promise<ImportReport> {
    const started = this.now();
    const log = new IssueLog(request.maxIssues ?? DEFAULT_MAX_ISSUES);
    const finish = report('members', log, started, () => this.now());
    const tooLarge =
      request.limit === 'lambda'
        ? sizeIssue([files.members, ...(files.levels === undefined ? [] : [files.levels])])
        : undefined;
    if (tooLarge !== undefined) {
      log.add({ file: files.members.name, row: 0, reason: tooLarge });
      return finish({});
    }
    const levels = files.levels === undefined ? [] : await readLevelRows(files.levels, log);
    const members = await readMemberRows(files.members, log);
    const read = { levelRows: levels.length, memberRows: members.length };
    if (log.hasIssues) {
      return finish(read);
    }
    const input = {
      levels,
      members,
      levelsFile: files.levels?.name ?? 'levels.csv',
      membersFile: files.members.name,
    };
    return this.applyChange(log, read, finish, request, (model) =>
      planMembersImport(model, input, log.cap),
    );
  }

  public async importIntersections(
    cubeCode: string,
    source: CsvSource,
    request: ImportRequest,
  ): Promise<ImportReport> {
    const started = this.now();
    const log = new IssueLog(request.maxIssues ?? DEFAULT_MAX_ISSUES);
    const finish = report('intersections', log, started, () => this.now());
    const tooLarge = request.limit === 'lambda' ? sizeIssue([source]) : undefined;
    if (tooLarge !== undefined) {
      log.add({ file: source.name, row: 0, reason: tooLarge });
      return finish({});
    }
    try {
      const head = await this.options.documents?.current();
      if (head !== undefined && isAttributeDocument(head.document)) {
        return await this.importAttributeIntersections(
          head.document,
          cubeCode,
          source,
          log,
          finish,
          request,
        );
      }
      const model = await this.options.models.current();
      const { cube } = requireCube(model, cubeCode);
      const rows = await readIntersectionRows(source, cubeDimensionCodes(model, cube), log);
      if (log.hasIssues) {
        return finish({ rows: rows.length });
      }
      const input = { cubeCode, rows, file: source.name };
      return await this.applyChange(log, { rows: rows.length }, finish, request, (current) =>
        planIntersectionsImport(current, input, log.cap),
      );
    } catch (error) {
      if (error instanceof ImportError) {
        log.add({ file: '', row: 0, reason: error.message });
        return finish({});
      }
      throw error;
    }
  }

  /** The intersections of a model in the attribute format: one model change, by main item codes. */
  private async importAttributeIntersections(
    head: Parameters<typeof requireAttributeCube>[0],
    cubeCode: string,
    source: CsvSource,
    log: IssueLog,
    finish: (stats: Record<string, number>) => ImportReport,
    request: ImportRequest,
  ): Promise<ImportReport> {
    const { attributeModel } = this.options;
    if (attributeModel === undefined) {
      throw new ImportError('this environment does not import intersections into attribute models');
    }
    const { cube } = requireAttributeCube(head, cubeCode);
    const rows = await readIntersectionRows(source, attributeCubeDimensionCodes(head, cube), log);
    if (log.hasIssues) {
      return finish({ rows: rows.length });
    }
    const input = { cubeCode, rows, file: source.name };
    try {
      const applied = await attributeModel.run(request.user ?? 'import', (document) =>
        planAttributeIntersectionsImport(document, input, log.cap),
      );
      return finish(applied.data);
    } catch (error) {
      if (error instanceof ImportRejectedError) {
        log.addCounted(error.issues.total, error.issues.issues);
        return finish({ rows: rows.length });
      }
      if (error instanceof ModelError) {
        log.add({ file: '', row: 0, reason: error.message });
        return finish({});
      }
      throw error;
    }
  }

  /** Applies a planned change as one model change; the plan's own issues become the report. */
  private async applyChange(
    log: IssueLog,
    read: Record<string, number>,
    finish: (stats: Record<string, number>) => ImportReport,
    request: ImportRequest,
    plan: (model: LoadedModel) => DocumentChange<Record<string, number>>,
  ): Promise<ImportReport> {
    try {
      const applied = await this.options.models.apply(request.user ?? 'import', (model) => {
        // The plan runs again when another change wins the head: it starts from a clean slate.
        return plan(model);
      });
      return finish(applied.data);
    } catch (error) {
      if (error instanceof ImportRejectedError) {
        log.addCounted(error.issues.total, error.issues.issues);
        return finish(read);
      }
      if (error instanceof ImportError || error instanceof ModelError) {
        log.add({ file: '', row: 0, reason: error.message });
        return finish({});
      }
      throw error;
    }
  }

  /** Pass 2 and the commits, one scenario at a time (design §15.3). */
  private async commitScenarios(
    kind: CellsImport,
    plan: ValuesPlan,
    scanned: Record<string, number>,
    log: IssueLog,
    request: ImportRequest,
    finish: (stats: Record<string, number>, extra?: Partial<ImportReport>) => ImportReport,
  ): Promise<ImportReport> {
    const outcomes: ScenarioProgress[] = [];
    for (const scenario of plan.scenarios) {
      request.signal?.throwIfAborted();
      const progress = await this.importScenario(kind, plan, scenario, request);
      outcomes.push(progress);
      if (progress.status === 'failed') {
        log.add({
          file: plan.source.name,
          row: 0,
          reason: `scenario "${scenario.code}": ${progress.message ?? 'not imported'}`,
        });
      }
    }
    const stats: Record<string, number> = { ...scanned };
    for (const name of CELL_STATS) {
      stats[name] = outcomes.reduce((sum, outcome) => sum + (outcome.stats?.[name] ?? 0), 0);
    }
    const scenarioVersions = Object.fromEntries(
      outcomes
        .filter((outcome) => outcome.status === 'committed' && outcome.version !== undefined)
        .map((outcome) => [outcome.scenario, outcome.version as number]),
    );
    const scenarioOutcomes: ScenarioOutcome[] = outcomes.map((outcome) => ({
      scenario: outcome.scenario,
      status: outcome.status === 'running' ? 'failed' : outcome.status,
      ...(outcome.version === undefined ? {} : { version: outcome.version }),
      ...(outcome.message === undefined ? {} : { message: outcome.message }),
    }));
    return finish(stats, {
      scenarioOutcomes,
      ...(log.hasIssues || Object.keys(scenarioVersions).length === 0 ? {} : { scenarioVersions }),
    });
  }

  /**
   * One scenario, atomic on its own. A scenario an earlier run of the job finished is skipped; one
   * it started is looked up by its commit id from the version recorded before its first write.
   */
  private async importScenario(
    kind: CellsImport,
    plan: ValuesPlan,
    scenario: ScenarioLines,
    request: ImportRequest,
  ): Promise<ScenarioProgress> {
    const { scenarios, machine } = this.options;
    const commitId = `import:${request.jobId}:${scenario.code}`;
    const prior = request.resume?.get(scenario.code);
    if (prior?.status === 'committed' || prior?.status === 'unchanged') {
      return prior;
    }
    const record = async (progress: ScenarioProgress): Promise<ScenarioProgress> => {
      await request.onProgress?.(progress);
      return progress;
    };
    let startVersion = prior?.startVersion;
    try {
      if (startVersion === undefined) {
        startVersion = await scenarios.read(scenario.scenarioId, (view) => view.version);
        await record({ scenario: scenario.code, status: 'running', startVersion });
      }
      const landed = await scenarios.findCommit(scenario.scenarioId, commitId, startVersion);
      if (landed !== undefined) {
        return await record({
          scenario: scenario.code,
          status: 'committed',
          startVersion,
          version: landed.version,
          ...(prior?.stats === undefined ? {} : { stats: prior.stats }),
        });
      }
      const cells = await readScenarioCells(plan, scenario, request.signal);
      const outcome = await scenarios.commit(scenario.scenarioId, {
        epoch: plan.modelVersion,
        commitId,
        ...(request.user === undefined ? {} : { user: request.user }),
        plan: (state) => {
          const merged = (kind === 'holds' ? mergeHolds : mergeScenario)(
            state,
            plan,
            cells,
            machine,
          );
          return merged.base === undefined
            ? { result: merged.stats }
            : { base: merged.base, result: merged.stats };
        },
      });
      if (outcome.status === 'model_changed') {
        throw new ImportModelChangedError();
      }
      return await record({
        scenario: scenario.code,
        status: outcome.status === 'committed' ? 'committed' : 'unchanged',
        startVersion,
        ...(outcome.status === 'committed' ? { version: outcome.version } : {}),
        stats: outcome.result,
      });
    } catch (error) {
      const message = failureMessage(error);
      if (message === undefined) {
        throw error;
      }
      return record({
        scenario: scenario.code,
        status: 'failed',
        message,
        ...(startVersion === undefined ? {} : { startVersion }),
      });
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** Why a scenario was not imported, for the errors that mean "nothing was written, try again". */
function failureMessage(error: unknown): string | undefined {
  if (error instanceof ImportModelChangedError) {
    return 'the model changed while the import was running; upload the file again';
  }
  if (error instanceof ImportFileChangedError) {
    return error.message;
  }
  if (error instanceof CellRequestError) {
    return error.message;
  }
  return undefined;
}

/** Builds the report of an import from its log. */
function report(
  type: ImportType,
  log: IssueLog,
  started: number,
  now: () => number,
): (stats: Record<string, number>, extra?: Partial<ImportReport>) => ImportReport {
  return (stats, extra = {}) => ({
    type,
    ok: !log.hasIssues,
    issues: log.issues,
    totalIssues: log.total,
    truncated: log.truncated,
    stats,
    ...extra,
    durationMs: now() - started,
  });
}
