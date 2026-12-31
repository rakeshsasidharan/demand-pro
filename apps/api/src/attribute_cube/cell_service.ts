import type {
  AttributeCellEditRequest,
  AttributeCellMeta,
  AttributeCellQuery,
  AttributeHoldRequest,
  MeasureDefinition,
} from '@demandpro/domain';
import {
  createAggregatorRegistry,
  planEvaluation,
  type AggregatorRegistry,
} from '@demandpro/aggregation';
import type { AttributeScenarioCube } from './attribute_cube';
import { spreadAttributeEdit, type AttributeSpreadMeasure } from './spread';

/** What the cell functions read of a measure: an `AttributeMeasure` or a `MeasureDefinition`. */
export type AttributeContextMeasure = AttributeSpreadMeasure & Pick<MeasureDefinition, 'cubeId'>;

/** The cubes of one scenario, and which measures live in which. */
export interface AttributeCellContext {
  readonly cubes: ReadonlyMap<string, AttributeScenarioCube>;
  readonly measures: ReadonlyMap<string, AttributeContextMeasure>;
  /** The worksheet's row dimension ids, for `nonDimensioned` (D15). */
  readonly rowDimensionIds: readonly string[];
  /** Weeks with an index below this are closed (D13). */
  readonly lockedWeekCount: number;
  readonly registry?: AggregatorRegistry;
}

export interface AttributeQueryResult {
  readonly values: (number | null)[][][];
  readonly meta: AttributeCellMeta[][];
  readonly lockedPeriods: string[];
  readonly cellFlags: number[][][];
}

function cubeOf(
  context: AttributeCellContext,
  measureId: string,
): {
  cube: AttributeScenarioCube;
  measure: AttributeContextMeasure;
} {
  const measure = context.measures.get(measureId);
  const cube = measure === undefined ? undefined : context.cubes.get(measure.cubeId);
  if (measure === undefined || cube === undefined) {
    throw new RangeError(`unknown measure "${measureId}"`);
  }
  return { cube, measure };
}

function spreadable(
  cube: AttributeScenarioCube,
  measure: AttributeContextMeasure,
  registry: AggregatorRegistry,
): boolean {
  const plan = planEvaluation(
    measure.aggregation,
    {
      cubeDimensionIds: cube.structure.dimensionIds,
      timeDimensionId: cube.structure.timeDimensionId,
    },
    registry,
  );
  return plan.mode === 'single-pass'
    ? plan.aggregator.homogeneous
    : plan.steps.every((step) => step.aggregator.homogeneous);
}

/**
 * `POST /cells/query` on row paths (tech spec §8.3): values, editability, locked periods and
 * the override and hold flags. Throws `InvalidPathError` (answered as `400 invalid_path`) for a path the model
 * does not have. Steps on dimensions a measure's cube lacks are ignored, and the dimension is
 * reported as `nonDimensioned` (D15).
 */
export function queryAttributeCells(
  context: AttributeCellContext,
  query: Pick<AttributeCellQuery, 'rows' | 'measureIds' | 'periodIds'>,
): AttributeQueryResult {
  const registry = context.registry ?? createAggregatorRegistry();
  const values: (number | null)[][][] = [];
  const meta: AttributeCellMeta[][] = [];
  const cellFlags: number[][][] = [];
  for (const row of query.rows) {
    const rowValues: (number | null)[][] = [];
    const rowMeta: AttributeCellMeta[] = [];
    const rowFlags: number[][] = [];
    for (const measureId of query.measureIds) {
      const { cube, measure } = cubeOf(context, measureId);
      const scope = cube.resolveScope(row.path);
      const ranges = query.periodIds.map((periodId) => {
        const weeks = cube.structure.periodWeeks.get(periodId);
        if (weeks === undefined) {
          throw new RangeError(`unknown period member ${periodId}`);
        }
        return weeks;
      });
      rowValues.push(ranges.map(([lo, hi]) => cube.cellOverWeeks(measureId, scope, lo, hi)));
      rowFlags.push(
        ranges.map(
          ([lo, hi]) =>
            cube.overrideFlags(measureId, scope, lo, hi) | cube.holdFlags(measureId, scope, lo, hi),
        ),
      );
      const nonDimensioned = context.rowDimensionIds.filter(
        (id) => !cube.structure.dimensionIds.includes(id),
      );
      const reason = !measure.editable
        ? ('read_only_measure' as const)
        : !spreadable(cube, measure, registry)
          ? ('not_spreadable' as const)
          : undefined;
      rowMeta.push({
        editable: reason === undefined,
        ...(reason === undefined ? {} : { reason }),
        ...(nonDimensioned.length === 0 ? {} : { nonDimensioned }),
      });
    }
    values.push(rowValues);
    meta.push(rowMeta);
    cellFlags.push(rowFlags);
  }
  const anyCube = [...context.cubes.values()][0];
  const lockedPeriods =
    anyCube === undefined
      ? []
      : query.periodIds.filter((periodId) => {
          const weeks = anyCube.structure.periodWeeks.get(periodId);
          return weeks !== undefined && weeks[1] > weeks[0] && weeks[1] <= context.lockedWeekCount;
        });
  return { values, meta, lockedPeriods, cellFlags };
}

export interface AttributeEditOutcome {
  readonly applied: {
    index: number;
    method: string;
    leafCount: number;
    heldCount: number;
    resultingValue: number | null;
  }[];
  readonly rejected: {
    index: number;
    reason: string;
    currentValue?: number | null;
    message: string;
  }[];
  /** Every changed cell with its previous value, in the order applied (the delta of the batch). */
  readonly changes: {
    measureId: string;
    row: number;
    week: number;
    value: number | null;
    previous: number | null;
  }[];
}

/**
 * `PATCH /cells` on row paths (tech spec §8.4): edits are applied in order (D1e), each on the
 * result of the one before. A path the model does not have rejects the whole request
 * (`InvalidPathError`, `400 invalid_path`) before any edit is applied.
 */
export function editAttributeCells(
  context: AttributeCellContext,
  request: Pick<AttributeCellEditRequest, 'edits' | 'dryRun'>,
  options: { maxLeafCells?: number } = {},
): AttributeEditOutcome {
  // Validate every path first, so a bad one changes nothing.
  for (const edit of request.edits) {
    cubeOf(context, edit.measureId).cube.resolveScope(edit.path);
  }
  const applied: AttributeEditOutcome['applied'] = [];
  const rejected: AttributeEditOutcome['rejected'] = [];
  const changes: AttributeEditOutcome['changes'][number][] = [];
  request.edits.forEach((edit, index) => {
    const { cube, measure } = cubeOf(context, edit.measureId);
    const result = spreadAttributeEdit(
      cube,
      {
        measure,
        path: edit.path,
        periodId: edit.periodId,
        target: edit.clear === true ? null : edit.value,
        expectedValue: edit.expectedValue,
        lockedWeekCount: context.lockedWeekCount,
        ...(request.dryRun === undefined ? {} : { dryRun: request.dryRun }),
      },
      { ...(context.registry === undefined ? {} : { registry: context.registry }), ...options },
    );
    if (result.ok) {
      applied.push({
        index,
        method: result.method,
        leafCount: result.leafCount,
        heldCount: result.heldCount,
        resultingValue: result.resultingValue,
      });
      for (const change of result.edits) {
        changes.push({
          measureId: change.measureId,
          row: change.row,
          week: change.week,
          value: change.value,
          previous: change.previous,
        });
      }
    } else {
      rejected.push({
        index,
        reason: result.code,
        ...(result.currentValue === undefined ? {} : { currentValue: result.currentValue }),
        message: result.message,
      });
    }
  });
  return { applied, rejected, changes };
}

/** `POST /holds` on row paths (tech spec §8.5): holds or releases every open leaf under each cell. */
export function holdAttributeCells(
  context: AttributeCellContext,
  request: Pick<AttributeHoldRequest, 'cells' | 'held'>,
): { results: { index: number; leafCount: number }[] } {
  const resolved = request.cells.map((cell) => {
    const { cube } = cubeOf(context, cell.measureId);
    const weeks = cube.structure.periodWeeks.get(cell.periodId);
    if (weeks === undefined) {
      throw new RangeError(`unknown period member ${cell.periodId}`);
    }
    return { cube, cell, scope: cube.resolveScope(cell.path), weeks };
  });
  return {
    results: resolved.map(({ cube, cell, scope, weeks }, index) => ({
      index,
      leafCount: cube.holdLeaves(
        cell.measureId,
        scope,
        weeks[0],
        weeks[1],
        context.lockedWeekCount,
        request.held,
      ),
    })),
  };
}
