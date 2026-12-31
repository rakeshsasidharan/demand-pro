import {
  createAggregatorRegistry,
  planEvaluation,
  type AggregatorRegistry,
} from '@demandpro/aggregation';
import type { MeasureDefinition, RowPath } from '@demandpro/domain';
import { largestRemainderRound, roundToPrecision } from '../spread/rounding';
import { SPREAD_MAX_LEAF_CELLS } from '../spread/spread_engine';
import type { AttributeScenarioCube, CellChange } from './attribute_cube';

export type AttributeSpreadMeasure = Pick<
  MeasureDefinition,
  'id' | 'aggregation' | 'editable' | 'spreadFallback' | 'validation'
> & { readonly numberFormat: Pick<MeasureDefinition['numberFormat'], 'decimals'> };

export interface AttributeSpreadRequest {
  readonly measure: AttributeSpreadMeasure;
  /** The row path of the cell; `[]` is the All row. */
  readonly path: RowPath;
  /** Period member id of the cell. */
  readonly periodId: string;
  /** The entered value. `null` clears a cell and is only valid on a single leaf. */
  readonly target: number | null;
  /** The aggregate the user saw. When given, a different current aggregate is a `conflict`. */
  readonly expectedValue?: number | null;
  /** Weeks with an index below this are closed and locked against edits (D13). Default 0. */
  readonly lockedWeekCount?: number;
  /** Validate and report without applying or returning the changes. */
  readonly dryRun?: boolean;
}

export type SpreadMethod = 'set' | 'proportional' | 'equal' | 'clear';

export interface SpreadEdit extends CellChange {
  readonly previous: number | null;
  readonly effective: number | null;
  /** The stored value the change replaced, so an evaluation can put it back. */
  readonly replaced: number | null;
}

export interface AttributeSpreadApplied {
  readonly ok: true;
  readonly method: SpreadMethod;
  /** Leaf cells in the scope: intersections × weeks, locked ones included. */
  readonly leafCount: number;
  readonly changedCells: number;
  /** Held leaves in open weeks that the edit left alone. */
  readonly heldCount: number;
  readonly factor: number | null;
  readonly resultingValue: number | null;
  readonly roundingDelta: number;
  /**
   * Each changed cell: `value` is what is stored (an override for an override measure), and
   * `previous` and `effective` are the values aggregates saw before and see after, as the
   * history needs them.
   */
  readonly edits: readonly SpreadEdit[];
  readonly dryRun: boolean;
}

export type SpreadRejection =
  | 'not_editable'
  | 'not_spreadable'
  | 'no_basis'
  | 'locked_in_scope'
  | 'held_in_scope'
  | 'scope_too_large'
  | 'validation'
  | 'conflict';

export interface AttributeSpreadRejected {
  readonly ok: false;
  readonly code: SpreadRejection;
  readonly message: string;
  readonly leafCount?: number;
  /** For `conflict`: the aggregate as it is now. */
  readonly currentValue?: number | null;
}

export type AttributeSpreadResult = AttributeSpreadApplied | AttributeSpreadRejected;

export interface AttributeSpreadOptions {
  readonly registry?: AggregatorRegistry;
  readonly maxLeafCells?: number;
}

function reject(
  code: SpreadRejection,
  message: string,
  extra: Partial<AttributeSpreadRejected> = {},
): AttributeSpreadRejected {
  return { ok: false, code, message, ...extra };
}

/**
 * Spreads an edit on a row path and period down to the leaf cells of the scope (tech spec §7.1,
 * D1 to D1e): proportional with the equal or reject fallback, locked leaves (held or in a closed
 * week), largest-remainder rounding for sums, validation, and the size cap. An editable measure
 * is editable at every grouping (D28). Applies the change to the cube unless `dryRun`.
 */
export function spreadAttributeEdit(
  cube: AttributeScenarioCube,
  request: AttributeSpreadRequest,
  options: AttributeSpreadOptions = {},
): AttributeSpreadResult {
  const { measure, target } = request;
  const decimals = measure.validation?.integer === true ? 0 : measure.numberFormat.decimals;
  const { structure } = cube;
  if (!measure.editable) {
    return reject('not_editable', 'this measure is read-only');
  }
  const weeks = structure.periodWeeks.get(request.periodId);
  if (weeks === undefined) {
    throw new RangeError(`unknown period member ${request.periodId}`);
  }
  const [weekLo, weekHi] = weeks;
  const scope = cube.resolveScope(request.path);
  const leafCount = scope.rows.length * (weekHi - weekLo);
  if (leafCount === 0) {
    return reject('no_basis', 'there are no cells in the selected scope', { leafCount });
  }
  const registry = options.registry ?? createAggregatorRegistry();
  const plan = planEvaluation(
    measure.aggregation,
    { cubeDimensionIds: structure.dimensionIds, timeDimensionId: structure.timeDimensionId },
    registry,
  );
  const used =
    plan.mode === 'single-pass'
      ? [{ rule: plan.rule, aggregator: plan.aggregator }]
      : plan.steps.map((step) => ({ rule: step.rule, aggregator: step.aggregator }));
  const homogeneous = used.every(({ aggregator }) => aggregator.homogeneous);
  const allSum = used.every(({ rule }) => rule === 'sum');
  if (leafCount !== 1 && !homogeneous) {
    return reject(
      'not_spreadable',
      'this measure uses an aggregation that cannot be spread to its leaf cells',
      { leafCount },
    );
  }
  if (leafCount > (options.maxLeafCells ?? SPREAD_MAX_LEAF_CELLS)) {
    return reject(
      'scope_too_large',
      `this edit would touch ${leafCount} cells; the limit is ${options.maxLeafCells ?? SPREAD_MAX_LEAF_CELLS}`,
      { leafCount },
    );
  }
  const current = cube.cellOverWeeks(measure.id, scope, weekLo, weekHi);
  if (request.expectedValue !== undefined) {
    const seen = request.expectedValue;
    const same =
      seen === null || current === null
        ? seen === current
        : roundToPrecision(seen, decimals) === roundToPrecision(current, decimals);
    if (!same) {
      return reject('conflict', 'the cell changed since it was read', {
        currentValue: current,
        leafCount,
      });
    }
  }
  const validation = measure.validation;
  const outOfRange = (value: number): boolean =>
    (validation?.min !== undefined && value < validation.min) ||
    (validation?.max !== undefined && value > validation.max);
  if (target !== null) {
    if (outOfRange(target)) {
      return reject('validation', `${target} is outside the allowed range`, { leafCount });
    }
    if (validation?.integer === true && !Number.isInteger(target)) {
      return reject('validation', `${target} must be a whole number`, { leafCount });
    }
  }

  // Partition the leaves: locked (closed week or held) and open.
  const locked = request.lockedWeekCount ?? 0;
  const column = cube.column(measure.id);
  const { weekCount } = structure;
  const openRows: number[] = [];
  const openWeeks: number[] = [];
  let lockedSum = 0;
  let closedLeaves = 0;
  let heldLeaves = 0;
  for (const row of scope.rows) {
    for (let week = weekLo; week < weekHi; week += 1) {
      const value = column[row * weekCount + week] as number;
      const isClosed = week < locked;
      const isHeld = cube.isHeld(measure.id, row, week);
      if (isClosed || isHeld) {
        closedLeaves += isClosed ? 1 : 0;
        heldLeaves += isHeld && !isClosed ? 1 : 0;
        lockedSum += Number.isNaN(value) ? 0 : value;
      } else {
        openRows.push(row);
        openWeeks.push(week);
      }
    }
  }
  const lockedCount = closedLeaves + heldLeaves;
  const previous = (at: number): number | null => {
    const value = column[
      (openRows[at] as number) * weekCount + (openWeeks[at] as number)
    ] as number;
    return Number.isNaN(value) ? null : value;
  };

  if (target === null) {
    if (leafCount !== 1 || lockedCount > 0) {
      return reject('validation', 'only a single cell can be cleared', { leafCount });
    }
    return finish(
      cube,
      request,
      scope.steps,
      openRows,
      openWeeks,
      [null],
      'clear',
      leafCount,
      0,
      null,
      previous,
    );
  }
  if (openRows.length === 0) {
    return reject(
      closedLeaves > 0 ? 'locked_in_scope' : 'held_in_scope',
      closedLeaves > 0
        ? 'every cell in this scope is in a closed week or held'
        : 'every cell in this scope is held',
      { leafCount },
    );
  }
  if (leafCount === 1) {
    return finish(
      cube,
      request,
      scope.steps,
      openRows,
      openWeeks,
      [target],
      'set',
      leafCount,
      0,
      null,
      previous,
    );
  }
  if (lockedCount > 0 && !allSum) {
    return reject(
      closedLeaves > 0 ? 'locked_in_scope' : 'held_in_scope',
      'cells in this scope are locked, and only sum measures can be spread around them',
      { leafCount },
    );
  }

  // The amount the open leaves must add up to, and what they add up to now.
  const wanted = lockedCount > 0 ? target - lockedSum : target;
  const openValues = openRows.map((_, at) => previous(at));
  let openSum = 0;
  let positive = false;
  let negative = false;
  for (const value of openValues) {
    if (value !== null) {
      openSum += value;
      positive ||= value > 0;
      negative ||= value < 0;
    }
  }
  const basis = lockedCount > 0 ? openSum : current;
  const mixedSign = positive && negative;
  let method: SpreadMethod;
  let factor: number | null = null;
  let spread: Float64Array;
  if (basis !== null && basis !== 0 && !mixedSign) {
    method = 'proportional';
    factor = wanted / basis;
    spread = Float64Array.from(openValues, (value) =>
      value === null ? Number.NaN : value * (factor as number),
    );
  } else {
    if (measure.spreadFallback === 'reject') {
      return reject(
        'no_basis',
        'there is nothing to spread this value in proportion to, and this measure does not spread equally',
        { leafCount },
      );
    }
    method = 'equal';
    spread = new Float64Array(openRows.length).fill(allSum ? wanted / openRows.length : wanted);
  }

  // Round (D1d): largest remainder for sums so the leaves add up to the amount exactly.
  let rounded: Float64Array;
  if (allSum) {
    const present = Float64Array.from(spread.filter((value) => !Number.isNaN(value)));
    const fixed = largestRemainderRound(present, wanted, decimals);
    rounded = new Float64Array(spread.length);
    let next = 0;
    spread.forEach((value, at) => {
      rounded[at] = Number.isNaN(value) ? Number.NaN : (fixed[next++] as number);
    });
  } else {
    rounded = Float64Array.from(spread, (value) =>
      Number.isNaN(value) ? value : roundToPrecision(value, decimals),
    );
  }
  for (const value of rounded) {
    if (!Number.isNaN(value) && outOfRange(value)) {
      return reject('validation', `the spread gives ${value}, outside the allowed range`, {
        leafCount,
      });
    }
  }
  return finish(
    cube,
    request,
    scope.steps,
    openRows,
    openWeeks,
    Array.from(rounded, (value) => (Number.isNaN(value) ? null : value)),
    method,
    leafCount,
    heldLeaves,
    factor,
    previous,
  );
}

function finish(
  cube: AttributeScenarioCube,
  request: AttributeSpreadRequest,
  steps: Parameters<AttributeScenarioCube['applyChanges']>[1],
  rows: readonly number[],
  weeks: readonly number[],
  values: readonly (number | null)[],
  method: SpreadMethod,
  leafCount: number,
  heldCount: number,
  factor: number | null,
  previous: (at: number) => number | null,
): AttributeSpreadResult {
  const edits: SpreadEdit[] = [];
  const measureId = request.measure.id;
  // A value typed on one leaf of an override measure is always recorded as an override, even
  // when it equals the baseline (D21); other edits only touch leaves whose value changes.
  const recordsOverride = method === 'set' && cube.isOverrideMeasure(measureId);
  rows.forEach((row, at) => {
    const value = values[at] ?? null;
    const before = previous(at);
    const week = weeks[at] as number;
    const replaced = cube.baseValue(measureId, row, week);
    const unchanged = recordsOverride ? replaced === value : value === before;
    if (!unchanged) {
      edits.push({ measureId, row, week, value, previous: before, effective: value, replaced });
    }
  });
  const dryRun = request.dryRun === true;
  if (!dryRun) {
    cube.applyChanges(edits, steps);
  }
  const resulting = dryRun
    ? request.target
    : cube.cell(request.measure.id, request.path, request.periodId);
  return {
    ok: true,
    method,
    leafCount,
    changedCells: edits.length,
    heldCount,
    factor,
    resultingValue: resulting,
    roundingDelta:
      resulting === null || request.target === null
        ? 0
        : roundToPrecision(resulting - request.target, 9),
    edits: dryRun ? [] : edits,
    dryRun,
  };
}

export interface AttributeClearRequest {
  readonly measure: AttributeSpreadMeasure;
  readonly path: RowPath;
  readonly periodId: string;
  readonly expectedValue?: number | null;
  readonly lockedWeekCount?: number;
}

/**
 * Removes the overrides of every open leaf of a cell so they show the baseline again (D21, tech
 * spec §7.1 Clear). Closed leaves and held leaves (D23) keep theirs, except that a clear aimed at
 * one leaf clears it even when it is held. Applies the change to the cube.
 */
export function clearAttributeOverrides(
  cube: AttributeScenarioCube,
  request: AttributeClearRequest,
): AttributeSpreadResult {
  const { measure } = request;
  const { structure } = cube;
  if (!cube.isOverrideMeasure(measure.id)) {
    return reject('not_editable', 'only an override measure has overrides to clear');
  }
  if (!measure.editable) {
    return reject('not_editable', 'this measure is read-only');
  }
  const weeks = structure.periodWeeks.get(request.periodId);
  if (weeks === undefined) {
    throw new RangeError(`unknown period member ${request.periodId}`);
  }
  const [weekLo, weekHi] = weeks;
  const scope = cube.resolveScope(request.path);
  const leafCount = scope.rows.length * (weekHi - weekLo);
  if (leafCount === 0) {
    return reject('no_basis', 'there are no cells in the selected scope', { leafCount });
  }
  const decimals = measure.validation?.integer === true ? 0 : measure.numberFormat.decimals;
  const current = cube.cellOverWeeks(measure.id, scope, weekLo, weekHi);
  if (request.expectedValue !== undefined) {
    const seen = request.expectedValue;
    const same =
      seen === null || current === null
        ? seen === current
        : roundToPrecision(seen, decimals) === roundToPrecision(current, decimals);
    if (!same) {
      return reject('conflict', 'the cell changed since it was read', {
        currentValue: current,
        leafCount,
      });
    }
  }
  const locked = Math.min(Math.max(request.lockedWeekCount ?? 0, 0), structure.weekCount);
  const overrideOf = cube.baselineOf(measure.id) as string;
  const edits: SpreadEdit[] = [];
  let heldCount = 0;
  for (const row of scope.rows) {
    for (let week = Math.max(weekLo, locked); week < weekHi; week += 1) {
      if (leafCount > 1 && cube.isHeld(measure.id, row, week)) {
        heldCount += 1;
        continue;
      }
      const replaced = cube.baseValue(measure.id, row, week);
      if (replaced !== null) {
        edits.push({
          measureId: measure.id,
          row,
          week,
          value: null,
          replaced,
          previous: cube.effectiveValue(measure.id, row, week),
          effective: cube.baseValue(overrideOf, row, week),
        });
      }
    }
  }
  cube.applyChanges(edits, scope.steps);
  return {
    ok: true,
    method: 'clear',
    leafCount,
    changedCells: edits.length,
    heldCount,
    factor: null,
    resultingValue: cube.cellOverWeeks(measure.id, scope, weekLo, weekHi),
    roundingDelta: 0,
    edits,
    dryRun: false,
  };
}
