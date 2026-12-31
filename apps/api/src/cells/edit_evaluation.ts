import type { AggregatorRegistry } from '@demandpro/aggregation';
import type {
  AppliedEdit,
  CellEdit as CellEditInput,
  CellEditRequest,
  RejectedEdit,
} from '@demandpro/domain';
import type { CellEdit, LoadedCube } from '../cube';
import { clearOverrides, spreadEdit } from '../spread';
import { allowedLevelsOf, auditScope, closedPrefix, tupleFor } from './cell_scope';
import type { EditAuditRow } from './edit_persistence';
import { CellRequestError } from './errors';
import type { QueryContext, QueryMeasure } from './query_context';

export interface EvaluationOptions {
  /** Custom aggregators the measures may name. */
  readonly registry?: AggregatorRegistry;
  /** Overrides the leaf-cell cap of one edit (`SPREAD_MAX_LEAF_CELLS`). */
  readonly maxLeafCells?: number;
}

export interface Evaluation {
  readonly applied: AppliedEdit[];
  readonly rejected: RejectedEdit[];
  readonly audit: EditAuditRow[];
  /** The net base-cell changes of the applied edits, last write wins. */
  readonly changes: ReadonlyMap<string, TouchedCell>;
}

export interface TouchedCell {
  readonly cubeId: string;
  readonly loaded: LoadedCube;
  readonly edit: CellEdit;
}

/** Checks the request against the model and returns the ids of the cubes it touches. */
export function validateEditRequest(request: CellEditRequest, context: QueryContext): string[] {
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

/**
 * Runs the batch against the cubes in order, each edit seeing the result of the ones before
 * it (D1e). It is synchronous and leaves every cube exactly as it found it: the changes only
 * become visible once they are committed.
 */
export function evaluateEdits(
  request: CellEditRequest,
  context: QueryContext,
  loadedByCube: ReadonlyMap<string, LoadedCube>,
  reasons: ReadonlyMap<string, boolean>,
  options: EvaluationOptions = {},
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
              ...(options.registry === undefined ? {} : { registry: options.registry }),
              ...(options.maxLeafCells === undefined ? {} : { maxLeafCells: options.maxLeafCells }),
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
        heldCount: result.heldCount,
        resultingValue: result.resultingValue,
      });
      audit.push({
        measureId: measure.id,
        scope: auditScope(loaded, tuple, edit.periodId),
        oldAggregate: before,
        newAggregate: result.resultingValue,
        method: result.method,
        factor: result.factor,
        leafCount: result.leafCount,
        heldCount: result.heldCount,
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

/**
 * Step 10 (D22): the reason of an override edit. A code that is given must name an active reason.
 * An override measure with `reasonRequiredAbovePct` needs one when the relative change of the
 * edit reaches the threshold, or when the cell had no value or 0.
 */
export function checkReason(
  measure: { readonly override?: QueryMeasure['override'] },
  edit: Pick<CellEditInput, 'reasonCode' | 'clear' | 'value'>,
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
