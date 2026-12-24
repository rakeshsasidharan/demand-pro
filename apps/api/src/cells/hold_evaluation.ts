import type { HoldRequest } from '@demandpro/domain';
import type { HoldChange, LoadedCube } from '../cube';
import { SPREAD_MAX_LEAF_CELLS } from '../spread';
import { auditScope, closedPrefix, tupleFor } from './cell_scope';
import type { EditAuditRow } from './edit_persistence';
import { CellRequestError } from './errors';
import type { QueryContext } from './query_context';

export interface Evaluation {
  readonly results: Array<{ index: number; leafCount: number }>;
  readonly audit: EditAuditRow[];
  /** The final hold state of every leaf the request touched, last write wins. */
  readonly changes: ReadonlyMap<string, TouchedHold>;
}

export interface TouchedHold {
  readonly cubeId: string;
  readonly loaded: LoadedCube;
  readonly change: HoldChange;
}

/** Checks the request against the model and returns the ids of the cubes it touches. */
export function validateHoldRequest(request: HoldRequest, context: QueryContext): string[] {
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
  request.cells.forEach((cell, index) => {
    const measure = context.measures.get(cell.measureId);
    if (measure === undefined || !worksheet.measureIds.includes(cell.measureId)) {
      throw new CellRequestError(
        404,
        'not_found',
        `cells[${index}]: measure "${cell.measureId}" is not part of worksheet "${request.worksheetId}"`,
      );
    }
    if (!measure.editable) {
      throw new CellRequestError(
        400,
        'not_editable',
        `cells[${index}]: measure "${cell.measureId}" is read-only, so its cells cannot be held`,
      );
    }
    for (const dimensionId of Object.keys(cell.members)) {
      if (!allowedDimensions.has(dimensionId)) {
        throw new CellRequestError(
          400,
          'validation_error',
          `cells[${index}]: dimension "${dimensionId}" is neither a row dimension nor a slicer of worksheet "${request.worksheetId}"`,
        );
      }
    }
    cubeIds.add(measure.cubeId);
  });
  return [...cubeIds];
}

/**
 * Runs the request against the cubes in order, each cell seeing the ones before it. The cube
 * is changed while it runs and restored when it ends: the changes only become visible once
 * they are committed.
 */
export function evaluateHolds(
  request: HoldRequest,
  context: QueryContext,
  loadedByCube: ReadonlyMap<string, LoadedCube>,
  options: { readonly maxLeafCells?: number } = {},
): Evaluation {
  const results: Evaluation['results'] = [];
  const audit: EditAuditRow[] = [];
  const changes = new Map<string, TouchedHold>();
  const undo: Array<{ loaded: LoadedCube; changes: HoldChange[] }> = [];
  const maxLeafCells = options.maxLeafCells ?? SPREAD_MAX_LEAF_CELLS;
  try {
    request.cells.forEach((cell, index) => {
      const measure = context.measures.get(cell.measureId);
      const loaded = loadedByCube.get(measure?.cubeId as string) as LoadedCube;
      const { cube, structure } = loaded;
      const tuple = tupleFor(loaded, cell.members, {});
      const period = structure.time.idToIndex.get(cell.periodId);
      const weekLo = period === undefined ? undefined : structure.time.leafLo[period];
      const weekHi = period === undefined ? undefined : structure.time.leafHi[period];
      if (weekLo === undefined || weekHi === undefined) {
        throw new CellRequestError(
          400,
          'validation_error',
          `cells[${index}]: unknown period "${cell.periodId}"`,
        );
      }
      const rows = cube.resolveScope(tuple);
      const scopeLeaves = rows.length * (weekHi - weekLo);
      if (scopeLeaves > maxLeafCells) {
        throw new CellRequestError(
          400,
          'scope_too_large',
          `cells[${index}]: this would touch ${scopeLeaves} cells; the limit is ${maxLeafCells}`,
        );
      }
      const closedWeeks = closedPrefix(structure.time, context.closedWeekIds);
      const firstOpen = Math.max(weekLo, closedWeeks);
      const open = rows.length * Math.max(weekHi - firstOpen, 0);
      const applied: HoldChange[] = [];
      let alreadyHeld = 0;
      for (const row of rows) {
        for (let week = firstOpen; week < weekHi; week += 1) {
          if (cube.isHeld(cell.measureId, row, week) === request.held) {
            alreadyHeld += request.held ? 1 : 0;
            continue;
          }
          applied.push({ measureId: cell.measureId, row, week, held: request.held });
        }
      }
      results.push({ index, leafCount: open });
      if (applied.length === 0) {
        return;
      }
      cube.applyHoldChanges(applied);
      undo.push({
        loaded,
        changes: applied.map((change) => ({ ...change, held: !change.held })),
      });
      for (const change of applied) {
        changes.set(`${measure?.cubeId}|${change.measureId}|${change.row}|${change.week}`, {
          cubeId: measure?.cubeId as string,
          loaded,
          change,
        });
      }
      audit.push({
        measureId: cell.measureId,
        scope: auditScope(loaded, tuple, cell.periodId),
        oldAggregate: null,
        newAggregate: null,
        method: request.held ? 'hold' : 'release',
        factor: null,
        leafCount: open,
        heldCount: alreadyHeld,
        reasonCode: null,
        note: null,
      });
    });
  } finally {
    for (let step = undo.length - 1; step >= 0; step -= 1) {
      const { loaded, changes: reverse } = undo[step] as (typeof undo)[number];
      loaded.cube.applyHoldChanges(reverse);
    }
  }
  return { results, audit, changes };
}
