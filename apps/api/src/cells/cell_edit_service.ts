import type { AggregatorRegistry } from '@demandpro/aggregation';
import type {
  AppliedEdit,
  CellEdit as CellEditInput,
  CellEditRequest,
  CellEditResult,
  RejectedEdit,
} from '@demandpro/domain';
import type pg from 'pg';
import type { CellEdit, CubeTarget, LoadedCube } from '../cube';
import { clearOverrides, spreadEdit } from '../spread';
import { allowedLevelsOf, closedPrefix, tupleFor } from './cell_scope';
import type { CubeProvider } from './cube_provider';
import {
  writeAuditRows,
  writePlanningValues,
  type EditAuditRow,
  type PersistedCell,
} from './edit_persistence';
import { CellRequestError } from './errors';
import { ModelContextCache, type QueryContext, type QueryMeasure } from './query_context';

export interface CellEditServiceOptions {
  /** Custom aggregators the measures may name. */
  readonly registry?: AggregatorRegistry;
  /** Shared with the query service so both read the model once per `model_version`. */
  readonly contexts?: ModelContextCache;
  /** Overrides the leaf-cell cap of one edit (`SPREAD_MAX_LEAF_CELLS`). */
  readonly maxLeafCells?: number;
  /** Receives one line per decision worth logging (batches committed, retries). */
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
}

/** How often a batch is retried when the model changes between reading it and locking. */
const MAX_MODEL_ATTEMPTS = 3;

interface Evaluation {
  readonly applied: AppliedEdit[];
  readonly rejected: RejectedEdit[];
  readonly audit: EditAuditRow[];
  /** The net base-cell changes of the applied edits, last write wins. */
  readonly changes: ReadonlyMap<string, TouchedCell>;
}

interface TouchedCell {
  readonly cubeId: string;
  readonly loaded: LoadedCube;
  readonly edit: CellEdit;
}

/** The advisory lock key of a scenario: one writer at a time across all instances (tech spec §6.4). */
const SCENARIO_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('demandpro:scenario:' || $1::text, 0))`;

/**
 * Applies `PATCH /cells` (tech spec §8.4, §6.4, §7.2): ordered batches of edits at any level,
 * each atomic on its own. Valid edits are persisted together in one transaction and
 * rejected ones are reported individually.
 */
export class CellEditService {
  private readonly contexts: ModelContextCache;

  constructor(
    private readonly pool: pg.Pool,
    private readonly cubes: CubeProvider,
    private readonly options: CellEditServiceOptions = {},
  ) {
    this.contexts = options.contexts ?? new ModelContextCache(pool);
  }

  async edit(request: CellEditRequest, user?: string): Promise<CellEditResult> {
    if (!/^[1-9]\d{0,17}$/.test(request.scenarioId)) {
      throw new CellRequestError(
        404,
        'not_found',
        `Scenario "${request.scenarioId}" does not exist`,
      );
    }
    for (let attempt = 1; ; attempt += 1) {
      const versions = await this.currentVersions(request.scenarioId);
      const context = await this.contexts.get(versions.model);
      const cubeIds = this.validate(request, context);
      const outcome =
        request.dryRun === true
          ? await this.dryRun(request, context, cubeIds, versions)
          : await this.commit(request, context, cubeIds, user);
      if (outcome !== 'model_changed') {
        return outcome;
      }
      this.options.log?.('cell_edit.model_changed', { scenarioId: request.scenarioId, attempt });
      if (attempt >= MAX_MODEL_ATTEMPTS) {
        throw new CellRequestError(
          409,
          'model_changed',
          'The model changed while the edit was being applied; reload the worksheet and try again',
        );
      }
    }
  }

  private async currentVersions(scenarioId: string): Promise<{ model: number; scenario: number }> {
    const result = await this.pool.query<{ model: string; scenario: string | null }>(
      `SELECT (SELECT version::text FROM model_version WHERE id = 1) AS model,
              (SELECT version::text FROM scenario_version WHERE scenario_id = $1) AS scenario`,
      [scenarioId],
    );
    const row = result.rows[0];
    if (row === undefined || row.scenario === null) {
      throw new CellRequestError(404, 'not_found', `Scenario "${scenarioId}" does not exist`);
    }
    return { model: Number(row.model), scenario: Number(row.scenario) };
  }

  /** Checks the request against the model and returns the ids of the cubes it touches. */
  private validate(request: CellEditRequest, context: QueryContext): string[] {
    const worksheet = context.worksheets.get(request.worksheetId);
    if (worksheet === undefined) {
      throw new CellRequestError(
        404,
        'not_found',
        `Worksheet "${request.worksheetId}" does not exist`,
      );
    }
    const allowedDimensions = new Set([
      ...worksheet.rowDimensionIds,
      ...worksheet.slicerDimensionIds,
    ]);
    const cubeIds = new Set<string>();
    request.edits.forEach((edit, index) => {
      const measure = context.measures.get(edit.measureId);
      if (measure === undefined || !worksheet.measureIds.includes(edit.measureId)) {
        throw new CellRequestError(
          400,
          'validation_error',
          `edits[${index}]: measure "${edit.measureId}" is not part of worksheet "${request.worksheetId}"`,
        );
      }
      for (const dimensionId of Object.keys(edit.members)) {
        if (!allowedDimensions.has(dimensionId)) {
          throw new CellRequestError(
            400,
            'validation_error',
            `edits[${index}]: dimension "${dimensionId}" is neither a row dimension nor a slicer of worksheet "${request.worksheetId}"`,
          );
        }
      }
      cubeIds.add(measure.cubeId);
    });
    return [...cubeIds];
  }

  /** Whether each reason code named by the batch is active; unknown codes are absent (D22). */
  private async loadReasons(request: CellEditRequest): Promise<ReadonlyMap<string, boolean>> {
    const codes = [
      ...new Set(
        request.edits.flatMap((edit) => (edit.reasonCode === undefined ? [] : [edit.reasonCode])),
      ),
    ];
    if (codes.length === 0) {
      return new Map();
    }
    const result = await this.pool.query<{ code: string; active: boolean }>(
      'SELECT code, active FROM override_reason WHERE code = ANY($1::text[])',
      [codes],
    );
    return new Map(result.rows.map((row) => [row.code, row.active]));
  }

  /** Reports what the batch would do, each edit seeing the ones before it, and writes nothing. */
  private async dryRun(
    request: CellEditRequest,
    context: QueryContext,
    cubeIds: readonly string[],
    versions: { model: number; scenario: number },
  ): Promise<CellEditResult> {
    const loaded = new Map<string, LoadedCube>();
    for (const cubeId of cubeIds) {
      loaded.set(
        cubeId,
        (await this.cubes.acquire({ cubeId, scenarioId: request.scenarioId })).loaded,
      );
    }
    const evaluation = this.evaluate(request, context, loaded, await this.loadReasons(request));
    return { versions, applied: evaluation.applied, rejected: evaluation.rejected };
  }

  /** One transaction: lock, catch up, evaluate, persist, audit, bump the version, commit. */
  private async commit(
    request: CellEditRequest,
    context: QueryContext,
    cubeIds: readonly string[],
    user: string | undefined,
  ): Promise<CellEditResult | 'model_changed'> {
    const reasons = await this.loadReasons(request);
    const client = await this.pool.connect();
    let committed: { evaluation: Evaluation; from: number; to: number } | undefined;
    let result: CellEditResult | 'model_changed';
    try {
      await client.query('BEGIN');
      await client.query(SCENARIO_LOCK_SQL, [request.scenarioId]);
      // A model change takes this row FOR UPDATE, so it waits for the batch (and the other way round).
      const model = await client.query<{ version: string }>(
        'SELECT version::text AS version FROM model_version WHERE id = 1 FOR SHARE',
      );
      if (Number(model.rows[0]?.version) !== context.modelVersion) {
        await client.query('ROLLBACK');
        return 'model_changed';
      }
      const locked = await client.query<{ version: string }>(
        'SELECT version::text AS version FROM scenario_version WHERE scenario_id = $1 FOR UPDATE',
        [request.scenarioId],
      );
      const lockedRow = locked.rows[0];
      if (lockedRow === undefined) {
        throw new CellRequestError(
          404,
          'not_found',
          `Scenario "${request.scenarioId}" does not exist`,
        );
      }
      const from = Number(lockedRow.version);

      const loaded = new Map<string, LoadedCube>();
      for (const cubeId of cubeIds) {
        const target: CubeTarget = { cubeId, scenarioId: request.scenarioId };
        loaded.set(cubeId, (await this.cubes.catchUpInTransaction(target, client)).loaded);
      }

      const evaluation = this.evaluate(request, context, loaded, reasons);
      let to = from;
      if (evaluation.changes.size > 0) {
        to = from + 1;
        await writePlanningValues(
          client,
          { scenarioId: request.scenarioId, version: to, user },
          toPersistedCells(evaluation.changes),
        );
        await client.query('UPDATE scenario_version SET version = $2 WHERE scenario_id = $1', [
          request.scenarioId,
          to,
        ]);
      }
      await writeAuditRows(
        client,
        request.scenarioId,
        request.source ?? 'ui',
        user,
        evaluation.audit,
      );
      await client.query('COMMIT');
      committed = { evaluation, from, to };
      result = {
        versions: { model: context.modelVersion, scenario: to },
        applied: evaluation.applied,
        rejected: evaluation.rejected,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    // Step 8: the local cube follows the commit. Other instances catch up on their next request.
    if (committed !== undefined && committed.to !== committed.from) {
      const byCube = new Map<string, CellEdit[]>();
      for (const touched of committed.evaluation.changes.values()) {
        const edits = byCube.get(touched.cubeId) ?? [];
        edits.push(touched.edit);
        byCube.set(touched.cubeId, edits);
      }
      for (const [cubeId, edits] of byCube) {
        await this.cubes.applyCommitted(
          { cubeId, scenarioId: request.scenarioId },
          edits,
          committed.from,
          committed.to,
        );
      }
    }
    if (committed !== undefined) {
      this.options.log?.('cell_edit.committed', {
        scenarioId: request.scenarioId,
        edits: request.edits.length,
        applied: committed.evaluation.applied.length,
        rejected: committed.evaluation.rejected.length,
        cells: committed.evaluation.changes.size,
        scenarioVersion: committed.to,
        user,
      });
    }
    return result;
  }

  /**
   * Runs the batch against the cubes in order, each edit seeing the result of the ones before
   * it (D1e). It is synchronous and leaves every cube exactly as it found it: the changes only
   * become visible once they are committed.
   */
  private evaluate(
    request: CellEditRequest,
    context: QueryContext,
    loadedByCube: ReadonlyMap<string, LoadedCube>,
    reasons: ReadonlyMap<string, boolean>,
  ): Evaluation {
    const applied: AppliedEdit[] = [];
    const rejected: RejectedEdit[] = [];
    const audit: EditAuditRow[] = [];
    const changes = new Map<string, TouchedCell>();
    const undo: Array<{ loaded: LoadedCube; edits: CellEdit[] }> = [];
    const lockedWeeks = new Map<LoadedCube, number>();
    try {
      request.edits.forEach((edit, index) => {
        const measure = context.measures.get(edit.measureId) as QueryMeasure;
        const loaded = loadedByCube.get(measure.cubeId) as LoadedCube;
        const { cube, structure } = loaded;
        const tuple = tupleFor(loaded, edit.members, {});
        const period = structure.time.idToIndex.get(edit.periodId);
        if (period === undefined) {
          throw new CellRequestError(
            400,
            'validation_error',
            `edits[${index}]: unknown period "${edit.periodId}"`,
          );
        }
        let lockedWeekCount = lockedWeeks.get(loaded);
        if (lockedWeekCount === undefined) {
          lockedWeekCount = closedPrefix(structure.time, context.closedWeekIds);
          lockedWeeks.set(loaded, lockedWeekCount);
        }
        const allowedLevels = allowedLevelsOf(measure, context);
        const before = cube.cell(measure.id, tuple, period);
        const clearing = edit.clear === true;
        const result = clearing
          ? clearOverrides(cube, {
              measure,
              tuple,
              period,
              expectedValue: edit.expectedValue,
              lockedWeekCount,
              ...(allowedLevels === undefined ? {} : { allowedLevels }),
            })
          : spreadEdit(
              cube,
              {
                measure,
                tuple,
                period,
                target: edit.value,
                expectedValue: edit.expectedValue,
                lockedWeekCount,
                ...(allowedLevels === undefined ? {} : { allowedLevels }),
              },
              {
                ...(this.options.registry === undefined ? {} : { registry: this.options.registry }),
                ...(this.options.maxLeafCells === undefined
                  ? {}
                  : { maxLeafCells: this.options.maxLeafCells }),
              },
            );
        if (!result.ok) {
          rejected.push(rejection(index, result));
          return;
        }
        const reasonIssue = checkReason(measure, edit, before, reasons);
        if (reasonIssue !== undefined) {
          rejected.push(rejection(index, reasonIssue));
          return;
        }
        const reverse = result.edits.map((change): CellEdit => ({
          measureId: change.measureId,
          row: change.row,
          week: change.week,
          value: cube.baseValue(change.measureId, change.row, change.week),
        }));
        cube.applyEdits(result.edits);
        undo.push({ loaded, edits: reverse });
        for (const change of result.edits) {
          changes.set(`${measure.cubeId}|${change.measureId}|${change.row}|${change.week}`, {
            cubeId: measure.cubeId,
            loaded,
            edit: change,
          });
        }
        applied.push({
          index,
          method: result.method,
          leafCount: result.leafCount,
          heldCount: 0,
          resultingValue: result.resultingValue,
        });
        audit.push({
          measureId: measure.id,
          scope: auditScope(loaded, tuple, edit),
          oldAggregate: before,
          newAggregate: result.resultingValue,
          method: result.method,
          factor: result.factor,
          leafCount: result.leafCount,
          heldCount: 0,
          reasonCode: edit.reasonCode ?? null,
          note: edit.note ?? null,
        });
      });
    } finally {
      for (let step = undo.length - 1; step >= 0; step -= 1) {
        const { loaded, edits } = undo[step] as (typeof undo)[number];
        loaded.cube.applyEdits(edits);
      }
    }
    return { applied, rejected, audit, changes };
  }
}

/**
 * Step 10 (D22): the reason of an override edit. A code that is given must name an active reason.
 * An override measure with `reasonRequiredAbovePct` needs one when the relative change of the
 * edit reaches the threshold, or when the cell had no value or 0.
 */
function checkReason(
  measure: QueryMeasure,
  edit: CellEditInput,
  before: number | null,
  reasons: ReadonlyMap<string, boolean>,
): { reason: RejectedEdit['reason']; message: string } | undefined {
  if (edit.reasonCode !== undefined && reasons.get(edit.reasonCode) !== true) {
    return {
      reason: 'unknown_reason',
      message: `"${edit.reasonCode}" is not an active override reason`,
    };
  }
  const threshold = measure.override?.reasonRequiredAbovePct;
  if (edit.clear === true || threshold === undefined || edit.value === null) {
    return undefined;
  }
  const required =
    before === null ||
    before === 0 ||
    (Math.abs(edit.value - before) / Math.abs(before)) * 100 >= threshold;
  if (required && edit.reasonCode === undefined) {
    return {
      reason: 'reason_required',
      message:
        before === null || before === 0
          ? 'a reason is required when the cell has no value'
          : `a reason is required for changes of ${threshold}% or more`,
    };
  }
  return undefined;
}

function rejection(
  index: number,
  result: {
    reason: RejectedEdit['reason'];
    message: string;
    currentValue?: number | null;
  },
): RejectedEdit {
  return {
    index,
    reason: result.reason,
    ...(result.currentValue === undefined ? {} : { currentValue: result.currentValue }),
    message: result.message,
  };
}

function auditScope(
  loaded: LoadedCube,
  tuple: readonly number[],
  edit: CellEditInput,
): Record<string, unknown> {
  const members: Record<string, string> = {};
  loaded.structure.dimensionIds.forEach((dimensionId, d) => {
    const index = loaded.structure.dimensions[d];
    members[dimensionId] = index?.ids[tuple[d] as number] as string;
  });
  return { members, periodId: edit.periodId };
}

const weekIdCache = new WeakMap<LoadedCube, string[]>();

/** The period (week member) id of every week index of a cube. */
function weekIds(loaded: LoadedCube): string[] {
  let ids = weekIdCache.get(loaded);
  if (ids === undefined) {
    ids = [];
    const { time } = loaded.structure;
    for (let member = 0; member < time.size; member += 1) {
      if (time.isLeaf[member] === 1) {
        ids[time.leafLo[member] as number] = time.ids[member] as string;
      }
    }
    weekIdCache.set(loaded, ids);
  }
  return ids;
}

function toPersistedCells(changes: ReadonlyMap<string, TouchedCell>): PersistedCell[] {
  const cells: PersistedCell[] = [];
  for (const { loaded, edit } of changes.values()) {
    cells.push({
      measureId: edit.measureId,
      intersectionId: loaded.structure.rowIds[edit.row] as string,
      periodId: weekIds(loaded)[edit.week] as string,
      value: edit.value,
    });
  }
  return cells;
}
