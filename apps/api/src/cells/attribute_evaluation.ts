import type { AggregatorRegistry } from '@demandpro/aggregation';
import {
  canonicalPath,
  type AppliedEdit,
  type AttributeCellEditRequest,
  type AttributeHoldRequest,
  type AttributeMeasure,
  type AttributeWorksheet,
  type RejectedEdit,
  type RowPath,
} from '@demandpro/domain';
import {
  clearAttributeOverrides,
  InvalidPathError,
  type CellChange,
  spreadAttributeEdit,
  type AttributeScenarioCube,
  type Scope,
  type SpreadEdit,
} from '../attribute_cube';
import type { AttributeLoadedCube } from '../attribute_cube/attribute_state';
import {
  buildChangeSummary,
  encodeChangeSummary,
  type ChangedCell,
} from '../attribute_history/change_summary';
import type { AttributeScenarioState } from '../cube';
import type { HoldChange } from '../cube';
import {
  countEffects,
  type CellChange as CountChange,
  type CountEffect,
} from '../event_log/value_counts';
import type { AttributeModelDocument } from '../model_document/attribute_document';
import { SPREAD_MAX_LEAF_CELLS } from '../spread';
import { checkReason } from './edit_evaluation';
import type { EditAuditRow } from './edit_persistence';
import { CellRequestError } from './errors';

/**
 * The cell requests on row paths (tech spec D28, §8.3 to §8.5), checked against the attribute
 * model and run on a scenario's attribute cubes. Like the tree evaluation, a run leaves every
 * cube exactly as it found it: the changes only become visible once they are committed.
 */

export interface AttributeModelContext {
  readonly document: AttributeModelDocument;
  readonly worksheets: ReadonlyMap<string, AttributeWorksheet>;
  readonly measures: ReadonlyMap<string, AttributeMeasure>;
  /** Week ids that are closed (D13). */
  readonly closedWeekIds: ReadonlySet<string>;
}

const contexts = new WeakMap<AttributeModelDocument, AttributeModelContext>();

/** What a cell request reads of an attribute model, built once per document. */
export function attributeModelContext(document: AttributeModelDocument): AttributeModelContext {
  const cached = contexts.get(document);
  if (cached !== undefined) {
    return cached;
  }
  const closedWeekIds = new Set<string>();
  for (const dimension of document.dimensions) {
    if (dimension.kind !== 'time') {
      continue;
    }
    const { members } = dimension;
    members.ids.forEach((id, at) => {
      if (members.levels[at] === 'week' && members.statuses[at] === 'closed') {
        closedWeekIds.add(id);
      }
    });
  }
  const context: AttributeModelContext = {
    document,
    worksheets: new Map(document.worksheets.map((worksheet) => [worksheet.id, worksheet])),
    measures: new Map(document.measures.map((measure) => [measure.id, measure])),
    closedWeekIds,
  };
  contexts.set(document, context);
  return context;
}

/** The leading closed weeks of a cube's horizon: the weeks edits and holds leave alone (D13). */
export function lockedWeekCountOf(
  loaded: Pick<AttributeLoadedCube, 'structure'>,
  closedWeekIds: ReadonlySet<string>,
): number {
  const { weekIds } = loaded.structure;
  let count = 0;
  while (count < weekIds.length && closedWeekIds.has(weekIds[count] as string)) {
    count += 1;
  }
  return count;
}

export function worksheetOf(
  context: AttributeModelContext,
  worksheetId: string,
): AttributeWorksheet {
  const worksheet = context.worksheets.get(worksheetId);
  if (worksheet === undefined) {
    throw new CellRequestError(404, 'not_found', `Worksheet "${worksheetId}" does not exist`);
  }
  return worksheet;
}

/** The distinct dimensions of a worksheet's row attributes, in row order. */
export function rowDimensionIdsOf(worksheet: AttributeWorksheet): string[] {
  return [...new Set(worksheet.rows.map((row) => row.dimensionId))];
}

/** The measure of a request, which must be part of the worksheet. */
export function worksheetMeasure(
  context: AttributeModelContext,
  worksheet: AttributeWorksheet,
  measureId: string,
  label: string,
  status: 400 | 404 = 400,
): AttributeMeasure {
  const measure = context.measures.get(measureId);
  if (measure === undefined || !worksheet.measureIds.includes(measureId)) {
    throw new CellRequestError(
      status,
      status === 404 ? 'not_found' : 'validation_error',
      `${label}measure "${measureId}" is not part of worksheet "${worksheet.id}"`,
    );
  }
  return measure;
}

/** The loaded cube of a measure in a scenario state. */
export function loadedCubeOf(
  state: AttributeScenarioState,
  measure: Pick<AttributeMeasure, 'cubeId'>,
): AttributeLoadedCube {
  const loaded = state.cubes.get(measure.cubeId);
  if (loaded === undefined) {
    throw new CellRequestError(404, 'not_found', `Cube "${measure.cubeId}" does not exist`);
  }
  return loaded;
}

/**
 * Checks a row path (tech spec §8.3): every step names one of the worksheet's row attributes,
 * at most once, with a value from that attribute's list. Anything else is `400 invalid_path`.
 */
export function resolveWorksheetPath(
  cube: AttributeScenarioCube,
  worksheet: AttributeWorksheet,
  path: RowPath,
  label: string,
): Scope {
  const rowAttributes = new Set(worksheet.rows.map((row) => row.attributeId));
  path.forEach((step, at) => {
    if (!rowAttributes.has(step.attributeId)) {
      throw new CellRequestError(
        400,
        'invalid_path',
        `${label}step ${String(at)}: attribute "${step.attributeId}" is not a row attribute of worksheet "${worksheet.id}"`,
      );
    }
  });
  try {
    return cube.resolveScope(path);
  } catch (error) {
    if (error instanceof InvalidPathError) {
      throw new CellRequestError(400, 'invalid_path', `${label}${error.message}`);
    }
    throw error;
  }
}

/** The weeks `[lo, hi)` of a period of the cube's horizon. */
export function periodWeeksOf(
  loaded: Pick<AttributeLoadedCube, 'structure'>,
  periodId: string,
  label: string,
): readonly [number, number] {
  const weeks = loaded.structure.periodWeeks.get(periodId);
  if (weeks === undefined) {
    throw new CellRequestError(400, 'validation_error', `${label}unknown period "${periodId}"`);
  }
  return weeks;
}

/** The audit scope of a cell on a row path: the path in canonical order and the period (D30). */
function pathScope(path: RowPath, periodId: string): EditAuditRow['scope'] {
  return { path: canonicalPath(path), periodId };
}

/** Checks a whole edit request before any edit runs, so a bad one changes nothing. */
export function validateAttributeEdits(
  request: AttributeCellEditRequest,
  context: AttributeModelContext,
  state: AttributeScenarioState,
): void {
  const worksheet = worksheetOf(context, request.worksheetId);
  request.edits.forEach((edit, index) => {
    const label = `edits[${String(index)}]: `;
    const measure = worksheetMeasure(context, worksheet, edit.measureId, label);
    const loaded = loadedCubeOf(state, measure);
    resolveWorksheetPath(loaded.cube, worksheet, edit.path, label);
    periodWeeksOf(loaded, edit.periodId, label);
  });
}

/** Checks a whole hold request before any cell is held. */
export function validateAttributeHolds(
  request: AttributeHoldRequest,
  context: AttributeModelContext,
  state: AttributeScenarioState,
): void {
  const worksheet = worksheetOf(context, request.worksheetId);
  request.cells.forEach((cell, index) => {
    const label = `cells[${String(index)}]: `;
    const measure = worksheetMeasure(context, worksheet, cell.measureId, label, 404);
    if (!measure.editable) {
      throw new CellRequestError(
        400,
        'not_editable',
        `${label}measure "${cell.measureId}" is read-only, so its cells cannot be held`,
      );
    }
    const loaded = loadedCubeOf(state, measure);
    resolveWorksheetPath(loaded.cube, worksheet, cell.path, label);
    periodWeeksOf(loaded, cell.periodId, label);
  });
}

/** One stored cell a batch changed: its value before the batch and after it. */
export interface NetChange {
  readonly cubeId: string;
  readonly measureId: string;
  readonly row: number;
  readonly week: number;
  readonly before: number | null;
  value: number | null;
}

export interface AttributeEditEvaluation {
  readonly applied: AppliedEdit[];
  readonly rejected: RejectedEdit[];
  readonly audit: EditAuditRow[];
  /** One encoded change summary per audit row (D30). */
  readonly summaries: (Uint8Array | null)[];
  /** The net stored changes of the batch, last write wins, in the order first touched. */
  readonly changes: ReadonlyMap<string, NetChange>;
}

export interface AttributeEvaluationOptions {
  readonly registry?: AggregatorRegistry;
  readonly maxLeafCells?: number;
}

function cellKey(cubeId: string, measureId: string, row: number, week: number): string {
  return `${cubeId}|${measureId}|${String(row)}|${String(week)}`;
}

/**
 * Runs an edit batch in order, each edit on the result of the ones before (D1e), with the
 * reason rules of override measures (D22). Every applied edit gets an audit row on its path
 * and a change summary of the cells it changed, with the values aggregates saw before and see
 * after (D30).
 */
export function evaluateAttributeEdits(
  request: AttributeCellEditRequest,
  context: AttributeModelContext,
  state: AttributeScenarioState,
  reasons: ReadonlyMap<string, boolean>,
  options: AttributeEvaluationOptions = {},
): AttributeEditEvaluation {
  validateAttributeEdits(request, context, state);
  const applied: AppliedEdit[] = [];
  const rejected: RejectedEdit[] = [];
  const audit: EditAuditRow[] = [];
  const summaries: (Uint8Array | null)[] = [];
  const changes = new Map<string, NetChange>();
  const undo: { cube: AttributeScenarioCube; edits: readonly SpreadEdit[] }[] = [];
  const spreadOptions = {
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.maxLeafCells === undefined ? {} : { maxLeafCells: options.maxLeafCells }),
  };
  try {
    request.edits.forEach((edit, index) => {
      const measure = context.measures.get(edit.measureId) as AttributeMeasure;
      const loaded = loadedCubeOf(state, measure);
      const { cube } = loaded;
      const lockedWeekCount = lockedWeekCountOf(loaded, context.closedWeekIds);
      const before = cube.cell(measure.id, edit.path, edit.periodId);
      const result =
        edit.clear === true
          ? clearAttributeOverrides(cube, {
              measure,
              path: edit.path,
              periodId: edit.periodId,
              expectedValue: edit.expectedValue,
              lockedWeekCount,
            })
          : spreadAttributeEdit(
              cube,
              {
                measure,
                path: edit.path,
                periodId: edit.periodId,
                target: edit.value,
                expectedValue: edit.expectedValue,
                lockedWeekCount,
              },
              spreadOptions,
            );
      if (!result.ok) {
        rejected.push({
          index,
          reason: result.code,
          ...(result.currentValue === undefined ? {} : { currentValue: result.currentValue }),
          message: result.message,
        });
        return;
      }
      const reasonIssue = checkReason(measure, edit, before, reasons);
      if (reasonIssue !== undefined) {
        // Both functions apply what they spread: a rejected edit is taken back at once, so the
        // edits after it do not see it.
        cube.applyChanges(restoring(result.edits));
        rejected.push({ index, reason: reasonIssue.reason, message: reasonIssue.message });
        return;
      }
      undo.push({ cube, edits: result.edits });
      for (const change of result.edits) {
        const key = cellKey(measure.cubeId, change.measureId, change.row, change.week);
        const known = changes.get(key);
        if (known === undefined) {
          changes.set(key, {
            cubeId: measure.cubeId,
            measureId: change.measureId,
            row: change.row,
            week: change.week,
            before: change.replaced,
            value: change.value,
          });
        } else {
          known.value = change.value;
        }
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
        scope: pathScope(edit.path, edit.periodId),
        oldAggregate: before,
        newAggregate: result.resultingValue,
        method: result.method,
        factor: result.factor,
        leafCount: result.leafCount,
        heldCount: result.heldCount,
        reasonCode: edit.reasonCode ?? null,
        note: edit.note ?? null,
      });
      summaries.push(summaryOf(loaded, result.edits));
    });
  } finally {
    for (let step = undo.length - 1; step >= 0; step -= 1) {
      const { cube, edits } = undo[step] as (typeof undo)[number];
      cube.applyChanges(restoring(edits));
    }
  }
  // A cell an edit changed and a later one changed back is no change.
  for (const [key, change] of changes) {
    if (change.before === change.value) {
      changes.delete(key);
    }
  }
  return { applied, rejected, audit, summaries, changes };
}

/** The changes that put back what `edits` replaced. */
function restoring(edits: readonly SpreadEdit[]): CellChange[] {
  return edits.map((change) => ({
    measureId: change.measureId,
    row: change.row,
    week: change.week,
    value: change.replaced,
  }));
}

function summaryOf(loaded: AttributeLoadedCube, edits: readonly SpreadEdit[]): Uint8Array | null {
  if (edits.length === 0) {
    return null;
  }
  const cells: ChangedCell[] = edits.map((change) => ({
    row: change.row,
    week: change.week,
    previous: change.previous,
    value: change.effective,
  }));
  return encodeChangeSummary(buildChangeSummary(loaded.structure, cells));
}

/**
 * What a batch does to the value counts (design §14.3): a stored cell that gains a value counts
 * +1, one that loses it -1.
 */
export function attributeCountEffects(
  state: AttributeScenarioState,
  changes: Iterable<NetChange>,
): CountEffect[] {
  const cells: CountChange[] = [];
  for (const change of changes) {
    const loaded = state.cubes.get(change.cubeId);
    if (loaded === undefined) {
      continue;
    }
    cells.push({
      measureId: change.measureId,
      intersectionId: loaded.structure.rowIds[change.row] as string,
      before: change.before,
      after: change.value,
    });
  }
  return countEffects(cells);
}

export interface AttributeHoldEvaluation {
  readonly results: { index: number; leafCount: number }[];
  readonly audit: EditAuditRow[];
  /** The final hold state of every leaf the request changed, last write wins. */
  readonly changes: ReadonlyMap<string, { readonly cubeId: string; readonly change: HoldChange }>;
}

/**
 * Holds or releases every open leaf under each cell (D23), in order. Leaves in closed weeks are
 * left alone. The cube is restored when the run ends.
 */
export function evaluateAttributeHolds(
  request: AttributeHoldRequest,
  context: AttributeModelContext,
  state: AttributeScenarioState,
  options: { readonly maxLeafCells?: number } = {},
): AttributeHoldEvaluation {
  validateAttributeHolds(request, context, state);
  const worksheet = worksheetOf(context, request.worksheetId);
  const results: AttributeHoldEvaluation['results'] = [];
  const audit: EditAuditRow[] = [];
  const changes = new Map<string, { cubeId: string; change: HoldChange }>();
  const undo: { cube: AttributeScenarioCube; changes: HoldChange[] }[] = [];
  const maxLeafCells = options.maxLeafCells ?? SPREAD_MAX_LEAF_CELLS;
  try {
    request.cells.forEach((cell, index) => {
      const label = `cells[${String(index)}]: `;
      const measure = context.measures.get(cell.measureId) as AttributeMeasure;
      const loaded = loadedCubeOf(state, measure);
      const { cube } = loaded;
      const scope = resolveWorksheetPath(cube, worksheet, cell.path, label);
      const [weekLo, weekHi] = periodWeeksOf(loaded, cell.periodId, label);
      const scopeLeaves = scope.rows.length * (weekHi - weekLo);
      if (scopeLeaves > maxLeafCells) {
        throw new CellRequestError(
          400,
          'scope_too_large',
          `${label}this would touch ${String(scopeLeaves)} cells; the limit is ${String(maxLeafCells)}`,
        );
      }
      const firstOpen = Math.max(weekLo, lockedWeekCountOf(loaded, context.closedWeekIds));
      const open = scope.rows.length * Math.max(weekHi - firstOpen, 0);
      const flipped: HoldChange[] = [];
      let alreadyHeld = 0;
      for (const row of scope.rows) {
        for (let week = firstOpen; week < weekHi; week += 1) {
          if (cube.isHeld(cell.measureId, row, week) === request.held) {
            alreadyHeld += request.held ? 1 : 0;
            continue;
          }
          flipped.push({ measureId: cell.measureId, row, week, held: request.held });
        }
      }
      results.push({ index, leafCount: open });
      if (flipped.length === 0) {
        return;
      }
      cube.applyHoldChanges(flipped);
      undo.push({ cube, changes: flipped.map((change) => ({ ...change, held: !change.held })) });
      for (const change of flipped) {
        changes.set(cellKey(measure.cubeId, change.measureId, change.row, change.week), {
          cubeId: measure.cubeId,
          change,
        });
      }
      audit.push({
        measureId: cell.measureId,
        scope: pathScope(cell.path, cell.periodId),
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
      const { cube, changes: reverse } = undo[step] as (typeof undo)[number];
      cube.applyHoldChanges(reverse);
    }
  }
  return { results, audit, changes };
}
