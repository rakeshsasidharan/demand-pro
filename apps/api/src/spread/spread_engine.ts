import {
  createAggregatorRegistry,
  planEvaluation,
  type AggregatorRegistry,
} from '@demandpro/aggregation';
import type { EditMethod, EditRejectionReason, MeasureDefinition } from '@demandpro/domain';
import type { CellEdit, ScenarioCube } from '../cube';
import { largestRemainderRound, roundToPrecision } from './rounding';

/** Default cap on the leaf cells one edit may touch (tech spec §7.1 step 9). */
export const SPREAD_MAX_LEAF_CELLS = 2_000_000;

/** The parts of a measure definition the spread needs. */
export type SpreadMeasure = Pick<
  MeasureDefinition,
  'id' | 'aggregation' | 'editable' | 'spreadFallback' | 'validation'
> & { readonly numberFormat: Pick<MeasureDefinition['numberFormat'], 'decimals'> };

export interface SpreadRequest {
  readonly measure: SpreadMeasure;
  /** One member index per cube dimension, at any level (the cell's row and slicer members). */
  readonly tuple: readonly number[];
  /** Member index of the period in the cube's time dimension, at any level. */
  readonly period: number;
  /** The entered value. `null` clears a cell and is only valid on a single leaf. */
  readonly target: number | null;
  /** The aggregate the user saw. When given, a different current aggregate is a `conflict`. */
  readonly expectedValue?: number | null;
  /** Weeks with an index below this are closed and locked against edits (D13). Default 0. */
  readonly lockedWeekCount?: number;
  /**
   * Per dimension id (the time dimension included): level indexes the measure may be edited at.
   * A dimension that is absent has no restriction (`editableLevels`, resolved to level indexes).
   */
  readonly allowedLevels?: Readonly<Record<string, ReadonlySet<number>>>;
  /** Validate and report without returning the cell changes to apply. */
  readonly dryRun?: boolean;
}

export interface SpreadOptions {
  readonly registry?: AggregatorRegistry;
  /** Default {@link SPREAD_MAX_LEAF_CELLS}. */
  readonly maxLeafCells?: number;
}

export interface SpreadApplied {
  readonly ok: true;
  readonly method: EditMethod;
  /** Leaf cells in the edited scope: intersections × weeks, locked ones included. */
  readonly leafCount: number;
  /** Leaf cells whose value changes. */
  readonly changedCells: number;
  /** Held leaves (D23) in the scope, in open weeks, that the edit left alone. */
  readonly heldCount: number;
  /** The proportional factor `k`, or `null` when none applies (a single cell or the equal fallback). */
  readonly factor: number | null;
  /** The cell's aggregate after the edit. Equal to the target for sum measures. */
  readonly resultingValue: number | null;
  /** `resultingValue − target`: at most half a unit of stored precision, and 0 for sum measures. */
  readonly roundingDelta: number;
  /** Base cell changes in row-major order. Empty for a dry run. */
  readonly edits: readonly CellEdit[];
  readonly dryRun: boolean;
}

export interface SpreadRejected {
  readonly ok: false;
  readonly reason: EditRejectionReason;
  readonly message: string;
  /** For a `conflict`: the current aggregate. */
  readonly currentValue?: number | null;
  /** Leaf cells in scope, when known (also reported for `scope_too_large`). */
  readonly leafCount?: number;
}

export type SpreadResult = SpreadApplied | SpreadRejected;

/** Rules for which scaling the values by a negative factor still scales the aggregate by it. */
const LINEAR_RULES: ReadonlySet<string> = new Set(['sum', 'average', 'weightedAverage']);

function reject(
  reason: EditRejectionReason,
  message: string,
  extra: Partial<SpreadRejected> = {},
): SpreadRejected {
  return { ok: false, reason, message, ...extra };
}

/**
 * Allocates an edit of a cell at any aggregation level down to its leaf cells (tech spec §7.1, D1).
 *
 * A pure function over the cube's data: it reads the cube and returns the base-cell changes to
 * persist (#18) and apply with `ScenarioCube.applyEdits`; it never leaves the cube changed.
 */
export function spreadEdit(
  cube: ScenarioCube,
  request: SpreadRequest,
  options: SpreadOptions = {},
): SpreadResult {
  const { measure, target } = request;
  const { structure } = cube;
  const decimals = measure.validation?.integer === true ? 0 : measure.numberFormat.decimals;
  const maxLeafCells = options.maxLeafCells ?? SPREAD_MAX_LEAF_CELLS;

  // 1. Eligibility: editable and every level allowed.
  if (!measure.editable) {
    return reject('not_editable', 'this measure is read-only');
  }
  const levelIssue = disallowedLevel(cube, request);
  if (levelIssue !== undefined) {
    return reject('not_editable', levelIssue);
  }

  const weekLo = structure.time.leafLo[request.period];
  const weekHi = structure.time.leafHi[request.period];
  if (weekLo === undefined || weekHi === undefined) {
    throw new RangeError(`unknown period member ${request.period}`);
  }
  const rows = cube.resolveScope(request.tuple);
  const weeks = weekHi - weekLo;
  const leafCount = rows.length * weeks;
  if (leafCount === 0) {
    return reject('no_basis', 'there are no cells in the selected scope', { leafCount });
  }
  const singleLeaf = leafCount === 1;

  const rules = effectiveRules(cube, measure, options.registry ?? createAggregatorRegistry());
  if (!singleLeaf && !rules.homogeneous) {
    return reject(
      'not_spreadable',
      'this measure uses an aggregation that cannot be spread to its leaf cells',
      { leafCount },
    );
  }
  if (leafCount > maxLeafCells) {
    return reject(
      'scope_too_large',
      `this edit would touch ${leafCount} cells; the limit is ${maxLeafCells}`,
      { leafCount },
    );
  }
  if (target === null && !singleLeaf) {
    return reject('validation', 'a blank value can only be entered on a single cell', {
      leafCount,
    });
  }

  // Validation of the entered value.
  let goal: number | null = null;
  if (target !== null) {
    if (!Number.isFinite(target)) {
      return reject('validation', 'the value must be a finite number', { leafCount });
    }
    goal = roundToPrecision(target, decimals);
    if (measure.validation?.integer === true && goal !== target) {
      return reject('validation', 'the value must be a whole number', { leafCount });
    }
    const bound = boundViolation(measure, goal);
    if (bound !== undefined) {
      return reject('validation', bound, { leafCount });
    }
  }

  // 2. Concurrency.
  const current = cube.cellOverWeeks(measure.id, request.tuple, weekLo, weekHi);
  if (request.expectedValue !== undefined) {
    const seen =
      request.expectedValue === null ? null : roundToPrecision(request.expectedValue, decimals);
    const now = current === null ? null : roundToPrecision(current, decimals);
    if (seen !== now) {
      return reject('conflict', 'the value changed since it was loaded', {
        currentValue: current,
        leafCount,
      });
    }
  }

  // 3. Partition the leaf cells: closed weeks and held leaves (D23) are locked. A single leaf is
  // always edited directly, held or not.
  const lockedBefore = Math.min(Math.max(request.lockedWeekCount ?? 0, 0), structure.weekCount);
  const openRow = new Int32Array(leafCount);
  const openWeek = new Int32Array(leafCount);
  const oldValues = new Float64Array(leafCount);
  let open = 0;
  let closedCount = 0;
  let heldCount = 0;
  let lockedSum = 0;
  let positive = false;
  let negative = false;
  let openSum = 0;
  let openNonNull = 0;
  for (const row of rows) {
    for (let week = weekLo; week < weekHi; week += 1) {
      const value = cube.effectiveValue(measure.id, row, week);
      const closed = week < lockedBefore;
      const held = !closed && !singleLeaf && cube.isHeld(measure.id, row, week);
      if (closed || held) {
        if (closed) {
          closedCount += 1;
        } else {
          heldCount += 1;
        }
        if (value !== null) {
          lockedSum += value;
        }
        continue;
      }
      openRow[open] = row;
      openWeek[open] = week;
      oldValues[open] = value ?? Number.NaN;
      open += 1;
      if (value !== null) {
        openNonNull += 1;
        openSum += value;
        positive ||= value > 0;
        negative ||= value < 0;
      }
    }
  }
  const lockedCount = closedCount + heldCount;

  // 4. Single leaf.
  if (singleLeaf) {
    if (open === 0) {
      return reject('locked_in_scope', 'this cell is in a closed period', { leafCount });
    }
    const result = new Float64Array([goal ?? Number.NaN]);
    return finish(cube, request, {
      method: 'set',
      factor: null,
      leafCount,
      rows: openRow,
      weeks: openWeek,
      count: 1,
      oldValues,
      newValues: result,
      weekLo,
      weekHi,
      goal,
      isSum: rules.allSum,
      decimals,
      heldCount: 0,
    });
  }
  const goalValue = goal as number;

  // 5/6. Choose the base and the target the open leaves must reach.
  let openTarget = goalValue;
  let base: number | null;
  if (lockedCount > 0) {
    if (!rules.allSum) {
      // Closed weeks take precedence over holds when both are present (tech spec §7.1 step 3).
      return closedCount > 0
        ? reject(
            'locked_in_scope',
            'the selection includes closed periods, which can only be edited for sum measures',
            { leafCount },
          )
        : reject(
            'held_in_scope',
            'the selection includes held cells, which can only be spread around for sum measures',
            { leafCount },
          );
    }
    if (open === 0) {
      return reject(
        closedCount > 0 ? 'locked_in_scope' : 'held_in_scope',
        closedCount === 0
          ? 'every cell in the selection is held'
          : heldCount === 0
            ? 'every cell in the selection is in a closed period'
            : 'every cell in the selection is in a closed period or held',
        { leafCount },
      );
    }
    openTarget = goalValue - lockedSum;
    base = openNonNull === 0 ? null : openSum;
  } else {
    base = current;
  }

  const newValues = new Float64Array(open);
  let method: EditMethod;
  let factor: number | null = null;
  if (base !== null && base !== 0) {
    if (positive && negative) {
      return reject(
        'mixed_sign',
        'the selection has both positive and negative values, so it cannot be spread proportionally',
        { leafCount },
      );
    }
    factor = openTarget / base;
    if (factor < 0 && !rules.linear) {
      return reject(
        'not_spreadable',
        'this measure cannot change sign when spread to its leaf cells',
        { leafCount },
      );
    }
    method = 'proportional';
    for (let index = 0; index < open; index += 1) {
      const old = oldValues[index] as number;
      newValues[index] = old === old ? old * factor : Number.NaN;
    }
  } else {
    if (measure.spreadFallback === 'reject') {
      return reject(
        'no_basis',
        'the selection is empty or zero, so there is nothing to spread proportionally',
        { leafCount },
      );
    }
    method = 'equal';
    newValues.fill(rules.allSum ? openTarget / open : openTarget);
  }

  // 7. Rounding (D1d).
  let rounded: Float64Array;
  if (rules.allSum) {
    if (method === 'proportional') {
      // Null leaves stay null: round the non-null ones, which add up to the target.
      const present = new Float64Array(openNonNull);
      let at = 0;
      for (let index = 0; index < open; index += 1) {
        if ((newValues[index] as number) === (newValues[index] as number)) {
          present[at] = newValues[index] as number;
          at += 1;
        }
      }
      const roundedPresent = largestRemainderRound(present, openTarget, decimals);
      rounded = new Float64Array(open);
      at = 0;
      for (let index = 0; index < open; index += 1) {
        if ((newValues[index] as number) === (newValues[index] as number)) {
          rounded[index] = roundedPresent[at] as number;
          at += 1;
        } else {
          rounded[index] = Number.NaN;
        }
      }
    } else {
      rounded = largestRemainderRound(newValues, openTarget, decimals);
    }
  } else {
    rounded = newValues.map((value) =>
      value === value ? roundToPrecision(value, decimals) : value,
    );
  }

  // 8. Validation of every resulting leaf.
  const violation = leafViolation(measure, rounded);
  if (violation !== undefined) {
    return reject('validation', violation, { leafCount });
  }

  return finish(cube, request, {
    method,
    factor,
    leafCount,
    rows: openRow,
    weeks: openWeek,
    count: open,
    oldValues,
    newValues: rounded,
    weekLo,
    weekHi,
    goal: goalValue,
    isSum: rules.allSum,
    decimals,
    heldCount,
  });
}

interface Outcome {
  readonly method: EditMethod;
  readonly factor: number | null;
  readonly leafCount: number;
  readonly rows: Int32Array;
  readonly weeks: Int32Array;
  readonly count: number;
  readonly oldValues: Float64Array;
  readonly newValues: Float64Array;
  readonly weekLo: number;
  readonly weekHi: number;
  readonly goal: number | null;
  readonly isSum: boolean;
  readonly decimals: number;
  readonly heldCount: number;
}

function finish(cube: ScenarioCube, request: SpreadRequest, outcome: Outcome): SpreadApplied {
  const measureId = request.measure.id;
  const edits: CellEdit[] = [];
  const undo: CellEdit[] = [];
  for (let index = 0; index < outcome.count; index += 1) {
    const before = outcome.oldValues[index] as number;
    const after = outcome.newValues[index] as number;
    const row = outcome.rows[index] as number;
    const week = outcome.weeks[index] as number;
    // Entering a value on one leaf of an override measure always records it as an override,
    // even when it equals the baseline; other edits only touch the leaves whose value changes.
    const recordsOverride = outcome.method === 'set' && cube.isOverrideMeasure(measureId);
    const unchanged = recordsOverride
      ? Object.is(cube.baseValue(measureId, row, week) ?? Number.NaN, after)
      : Object.is(before, after) || (before !== before && after !== after);
    if (unchanged) {
      continue;
    }
    edits.push({ measureId, row, week, value: after === after ? after : null });
    // Undo restores what is stored (an override measure stores overrides, not effective values).
    undo.push({ measureId, row, week, value: cube.baseValue(measureId, row, week) });
  }

  let resultingValue: number | null;
  if (outcome.isSum && !cube.isOverrideMeasure(measureId)) {
    resultingValue = outcome.goal;
  } else {
    // Non-sum rules: the aggregate can differ from the target by rounding, so read it back.
    cube.applyEdits(edits);
    try {
      resultingValue = cube.cellOverWeeks(measureId, request.tuple, outcome.weekLo, outcome.weekHi);
    } finally {
      cube.applyEdits(undo);
    }
  }
  const roundingDelta =
    resultingValue === null || outcome.goal === null
      ? 0
      : roundToPrecision(resultingValue - outcome.goal, 6);
  return {
    ok: true,
    method: outcome.method,
    leafCount: outcome.leafCount,
    changedCells: edits.length,
    heldCount: outcome.heldCount,
    factor: outcome.factor,
    resultingValue,
    roundingDelta,
    edits: request.dryRun === true ? [] : edits,
    dryRun: request.dryRun === true,
  };
}

export interface ClearRequest {
  readonly measure: SpreadMeasure;
  readonly tuple: readonly number[];
  readonly period: number;
  readonly expectedValue?: number | null;
  readonly lockedWeekCount?: number;
  readonly allowedLevels?: Readonly<Record<string, ReadonlySet<number>>>;
}

/**
 * Removes the overrides of every open leaf of a cell, so that they show the baseline again (D21,
 * tech spec §7.1 Clear). Closed leaves and held leaves (D23) keep theirs, except that a clear
 * aimed at a single leaf is a direct edit and clears it even when it is held. The result is an applied edit with method
 * `clear`; its cell changes set the stored override of each cleared leaf to null.
 */
export function clearOverrides(cube: ScenarioCube, request: ClearRequest): SpreadResult {
  const { measure } = request;
  const { structure } = cube;
  if (!cube.isOverrideMeasure(measure.id)) {
    return reject('not_editable', 'only an override measure has overrides to clear');
  }
  if (!measure.editable) {
    return reject('not_editable', 'this measure is read-only');
  }
  const levelIssue = disallowedLevel(cube, {
    ...request,
    target: 0,
  } as SpreadRequest);
  if (levelIssue !== undefined) {
    return reject('not_editable', levelIssue);
  }
  const weekLo = structure.time.leafLo[request.period];
  const weekHi = structure.time.leafHi[request.period];
  if (weekLo === undefined || weekHi === undefined) {
    throw new RangeError(`unknown period member ${request.period}`);
  }
  const decimals = measure.validation?.integer === true ? 0 : measure.numberFormat.decimals;
  const rows = cube.resolveScope(request.tuple);
  const leafCount = rows.length * (weekHi - weekLo);
  if (leafCount === 0) {
    return reject('no_basis', 'there are no cells in the selected scope', { leafCount });
  }
  const current = cube.cellOverWeeks(measure.id, request.tuple, weekLo, weekHi);
  if (request.expectedValue !== undefined) {
    const seen =
      request.expectedValue === null ? null : roundToPrecision(request.expectedValue, decimals);
    const now = current === null ? null : roundToPrecision(current, decimals);
    if (seen !== now) {
      return reject('conflict', 'the value changed since it was loaded', {
        currentValue: current,
        leafCount,
      });
    }
  }
  const lockedBefore = Math.min(Math.max(request.lockedWeekCount ?? 0, 0), structure.weekCount);
  const edits: CellEdit[] = [];
  const undo: CellEdit[] = [];
  let heldCount = 0;
  for (const row of rows) {
    for (let week = Math.max(weekLo, lockedBefore); week < weekHi; week += 1) {
      // Held leaves keep their overrides (D23), unless the clear is aimed at that one leaf.
      if (leafCount > 1 && cube.isHeld(measure.id, row, week)) {
        heldCount += 1;
        continue;
      }
      const stored = cube.baseValue(measure.id, row, week);
      if (stored !== null) {
        edits.push({ measureId: measure.id, row, week, value: null });
        undo.push({ measureId: measure.id, row, week, value: stored });
      }
    }
  }
  cube.applyEdits(edits);
  let resultingValue: number | null;
  try {
    resultingValue = cube.cellOverWeeks(measure.id, request.tuple, weekLo, weekHi);
  } finally {
    cube.applyEdits(undo);
  }
  return {
    ok: true,
    method: 'clear',
    leafCount,
    changedCells: edits.length,
    heldCount,
    factor: null,
    resultingValue,
    roundingDelta: 0,
    edits,
    dryRun: false,
  };
}

interface EffectiveRules {
  readonly homogeneous: boolean;
  readonly allSum: boolean;
  readonly linear: boolean;
}

function effectiveRules(
  cube: ScenarioCube,
  measure: SpreadMeasure,
  registry: AggregatorRegistry,
): EffectiveRules {
  const plan = planEvaluation(
    measure.aggregation,
    {
      cubeDimensionIds: cube.structure.dimensionIds,
      timeDimensionId: cube.structure.timeDimensionId,
    },
    registry,
  );
  const used =
    plan.mode === 'single-pass'
      ? [{ rule: plan.rule, aggregator: plan.aggregator }]
      : plan.steps.map((step) => ({ rule: step.rule, aggregator: step.aggregator }));
  return {
    homogeneous: used.every(({ aggregator }) => aggregator.homogeneous),
    allSum: used.every(({ rule }) => rule === 'sum'),
    linear: used.every(({ rule }) => LINEAR_RULES.has(rule)),
  };
}

export type Editability =
  | { readonly editable: true }
  | {
      readonly editable: false;
      readonly reason: 'read_only_measure' | 'level_not_editable' | 'not_spreadable';
    };

/**
 * Whether a cell of a row (a member tuple) can be edited in principle: the eligibility rules of
 * {@link spreadEdit} that do not depend on the period or the value. The cell query reports this
 * as `meta`; an edit is always checked again by `spreadEdit`, which is the authority.
 * A row with several intersections is only editable for measures that can be spread.
 */
export function describeEditability(
  cube: ScenarioCube,
  request: Pick<SpreadRequest, 'measure' | 'tuple' | 'allowedLevels'>,
  options: SpreadOptions = {},
): Editability {
  if (!request.measure.editable) {
    return { editable: false, reason: 'read_only_measure' };
  }
  if (
    disallowedLevel(cube, { ...request, period: -1, target: 0 } as SpreadRequest, false) !==
    undefined
  ) {
    return { editable: false, reason: 'level_not_editable' };
  }
  if (cube.resolveScope(request.tuple).length > 1) {
    const rules = effectiveRules(
      cube,
      request.measure,
      options.registry ?? createAggregatorRegistry(),
    );
    if (!rules.homogeneous) {
      return { editable: false, reason: 'not_spreadable' };
    }
  }
  return { editable: true };
}

function disallowedLevel(
  cube: ScenarioCube,
  request: SpreadRequest,
  includeTime = true,
): string | undefined {
  const { allowedLevels } = request;
  if (allowedLevels === undefined) {
    return undefined;
  }
  const { structure } = cube;
  const checks: Array<[string, number, Int32Array]> = structure.dimensionIds.map((id, d) => [
    id,
    request.tuple[d] as number,
    (structure.dimensions[d] as (typeof structure.dimensions)[number]).levelIndex,
  ]);
  if (includeTime) {
    checks.push([structure.timeDimensionId, request.period, structure.time.levelIndex]);
  }
  for (const [id, member, levels] of checks) {
    const allowed = allowedLevels[id];
    const level = levels[member];
    if (allowed !== undefined && level !== undefined && !allowed.has(level)) {
      return `this measure cannot be edited at that level of "${id}"`;
    }
  }
  return undefined;
}

function boundViolation(measure: SpreadMeasure, value: number): string | undefined {
  const { min, max } = measure.validation ?? {};
  if (min !== undefined && value < min) {
    return `${value} is below the minimum of ${min}`;
  }
  if (max !== undefined && value > max) {
    return `${value} is above the maximum of ${max}`;
  }
  return undefined;
}

function leafViolation(measure: SpreadMeasure, values: Float64Array): string | undefined {
  const { min, max } = measure.validation ?? {};
  if (min === undefined && max === undefined) {
    return undefined;
  }
  let below = 0;
  let above = 0;
  for (const value of values) {
    if (min !== undefined && value < min) {
      below += 1;
    }
    if (max !== undefined && value > max) {
      above += 1;
    }
  }
  if (below + above === 0) {
    return undefined;
  }
  const parts: string[] = [];
  if (below > 0) {
    parts.push(`${below} would fall below the minimum of ${min}`);
  }
  if (above > 0) {
    parts.push(`${above} would exceed the maximum of ${max}`);
  }
  return `the edit would put cells out of range: ${parts.join(' and ')}`;
}
