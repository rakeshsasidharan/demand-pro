import {
  createAggregatorRegistry,
  planEvaluation,
  type AggregatorRegistry,
  type EvaluationPlan,
} from '@demandpro/aggregation';
import type { Aggregation } from '@demandpro/domain';
import {
  finalizeRange,
  finalizeWeeks,
  isFastRule,
  reduceWeekly,
  type FastRule,
  type WeeklyPartials,
} from './fast_path';
import { reduceCells, type CellSet, type ReductionRun } from './general_path';
import { LruCache } from './lru';
import type { CubeStructure } from './structure';

export interface CubeMeasure {
  readonly id: string;
  readonly aggregation: Aggregation;
  /**
   * D21: the id of the baseline measure when this measure overrides one. The values passed for
   * this measure are then its sparse overrides (NaN = none); the cube aggregates the effective
   * values (override, else baseline).
   */
  readonly overrideOf?: string | undefined;
}

export interface ScenarioCubeOptions {
  readonly registry?: AggregatorRegistry;
  /** Resolved scopes kept (an LRU keyed by member tuple). Default 5000. */
  readonly scopeCacheSize?: number;
  /** Cached weekly vectors and general-path cells. Default 5000. */
  readonly valueCacheSize?: number;
  /** Evaluates every measure with the general path, even when the fast path applies. For tests and diagnostics. */
  readonly forceGeneralPath?: boolean;
}

/** One change to a base cell. A null value clears the cell. */
export interface CellEdit {
  readonly measureId: string;
  readonly row: number;
  readonly week: number;
  readonly value: number | null;
}

/** One change to the hold state of a leaf cell (D23). */
export interface HoldChange {
  readonly measureId: string;
  readonly row: number;
  readonly week: number;
  readonly held: boolean;
}

interface Scope {
  readonly rows: Int32Array;
  /** `[lo, hi)` leaf-position range per cube dimension. */
  readonly lo: Int32Array;
  readonly hi: Int32Array;
}

interface CachedValue {
  readonly measureId: string;
  /** The weight measure the value depends on, if any. */
  readonly weightMeasureId: string | undefined;
  readonly lo: Int32Array;
  readonly hi: Int32Array;
  readonly partials?: WeeklyPartials;
  readonly weekly?: Float64Array;
  readonly cell?: number | null;
}

interface MeasurePlan {
  readonly measure: CubeMeasure;
  readonly plan: EvaluationPlan;
  readonly fastRule: FastRule | undefined;
  readonly weightMeasureId: string | undefined;
  readonly runs: readonly ReductionRun[];
}

/**
 * The values of one scenario of one cube, with the scope and aggregate caches (tech spec §6.3).
 * Base values are `rowCount × weekCount` arrays per measure, NaN for null. Aggregates are never
 * stored: every result is derived from base cells (§6.1 rule 6) and cached by
 * (measure, scope), then dropped when an edit overlaps it.
 */
export class ScenarioCube {
  public readonly structure: CubeStructure;
  private readonly plans = new Map<string, MeasurePlan>();
  private readonly values: Map<string, Float64Array>;
  /** Effective columns (override, else baseline) of the override measures, by measure id. */
  private readonly effective = new Map<string, Float64Array>();
  /** Override measures by their baseline measure id. */
  private readonly overridesOfBaseline = new Map<string, string[]>();
  private readonly scopes: LruCache<string, Scope>;
  private readonly cache: LruCache<string, CachedValue>;
  private readonly forceGeneral: boolean;
  private readonly dimensionCount: number;
  private currentVersion = 0;
  /** D23: one flag per leaf cell (`row * weekCount + week`) of the measures that have holds. */
  private readonly holds = new Map<string, { flags: Uint8Array; count: number }>();
  /** Held-leaf counts per week of a scope, by measure; dropped when the measure's holds change. */
  private readonly holdCounts: LruCache<string, Float64Array>;
  /** The scenario version the hold set was last read or applied at (`scenario_version.holds_version`). */
  public holdsVersion = 0;

  public constructor(
    structure: CubeStructure,
    measures: readonly CubeMeasure[],
    values: ReadonlyMap<string, Float64Array>,
    options: ScenarioCubeOptions = {},
  ) {
    this.structure = structure;
    this.dimensionCount = structure.stride + 1;
    this.forceGeneral = options.forceGeneralPath === true;
    this.scopes = new LruCache(options.scopeCacheSize ?? 5000);
    this.cache = new LruCache(options.valueCacheSize ?? 5000);
    this.holdCounts = new LruCache(options.scopeCacheSize ?? 5000);
    const registry = options.registry ?? createAggregatorRegistry();
    const expected = structure.rowCount * structure.weekCount;
    this.values = new Map();
    for (const measure of measures) {
      const column = values.get(measure.id);
      if (column === undefined) {
        throw new RangeError(`no values for measure "${measure.id}"`);
      }
      if (column.length !== expected) {
        throw new RangeError(
          `measure "${measure.id}" has ${column.length} values, expected ${expected} (${structure.rowCount} rows × ${structure.weekCount} weeks)`,
        );
      }
      this.values.set(measure.id, column);
    }
    for (const measure of measures) {
      if (measure.overrideOf === undefined) {
        continue;
      }
      const baseline = this.values.get(measure.overrideOf);
      if (baseline === undefined) {
        throw new RangeError(
          `measure "${measure.id}" overrides "${measure.overrideOf}", which is not loaded`,
        );
      }
      const stored = this.values.get(measure.id) as Float64Array;
      const effective = new Float64Array(baseline.length);
      for (let at = 0; at < effective.length; at += 1) {
        const override = stored[at] as number;
        effective[at] = override === override ? override : (baseline[at] as number);
      }
      this.effective.set(measure.id, effective);
      const dependents = this.overridesOfBaseline.get(measure.overrideOf) ?? [];
      dependents.push(measure.id);
      this.overridesOfBaseline.set(measure.overrideOf, dependents);
    }
    for (const measure of measures) {
      const plan = planEvaluation(
        measure.aggregation,
        { cubeDimensionIds: structure.dimensionIds, timeDimensionId: structure.timeDimensionId },
        registry,
      );
      const weightMeasureId = measure.aggregation.weightMeasureId;
      if (weightMeasureId !== undefined && usesWeights(plan) && !this.values.has(weightMeasureId)) {
        throw new RangeError(
          `measure "${measure.id}" is weighted by "${weightMeasureId}", which is not loaded`,
        );
      }
      const fastRule =
        !this.forceGeneral && plan.mode === 'single-pass' && isFastRule(plan.rule)
          ? plan.rule
          : undefined;
      this.plans.set(measure.id, {
        measure,
        plan,
        fastRule,
        weightMeasureId: usesWeights(plan) ? weightMeasureId : undefined,
        runs: buildRuns(plan, structure),
      });
    }
  }

  /** Counts value changes applied since construction; the caller can pair it with `scenario_version`. */
  public get version(): number {
    return this.currentVersion;
  }

  public set version(value: number) {
    this.currentVersion = value;
  }

  public measureIds(): string[] {
    return [...this.plans.keys()];
  }

  /** Bytes held by the base value arrays and the positions. */
  public memoryBytes(): number {
    let bytes = this.structure.positions.byteLength;
    for (const { flags } of this.holds.values()) {
      bytes += flags.byteLength;
    }
    for (const column of this.values.values()) {
      bytes += column.byteLength;
    }
    for (const column of this.effective.values()) {
      bytes += column.byteLength;
    }
    return bytes;
  }

  /**
   * The stored value of one base cell, or null. For an override measure this is the override
   * (null when the leaf has none), which is what edits write and what is persisted.
   */
  public baseValue(measureId: string, row: number, week: number): number | null {
    const column = this.storedColumn(measureId);
    const value = column[row * this.structure.weekCount + week] as number;
    return value === value ? value : null;
  }

  /** The value of a leaf as aggregates see it: the override if there is one, else the baseline. */
  public effectiveValue(measureId: string, row: number, week: number): number | null {
    const column = this.column(measureId);
    const value = column[row * this.structure.weekCount + week] as number;
    return value === value ? value : null;
  }

  /** Whether the measure overrides a baseline (D21). */
  public isOverrideMeasure(measureId: string): boolean {
    return this.effective.has(measureId);
  }

  /**
   * For each week, how many leaves of the scope (intersections of the member tuple) carry an
   * override. Zero everywhere for a measure that is not an override.
   */
  public overrideCounts(measureId: string, tuple: readonly number[]): Float64Array {
    const counts = new Float64Array(this.structure.weekCount);
    if (!this.effective.has(measureId)) {
      return counts;
    }
    const scope = this.scope(tuple);
    const key = `${measureId}|o|${tupleKey(tuple)}`;
    const cached = this.cache.get(key);
    if (cached?.weekly !== undefined) {
      return cached.weekly;
    }
    const stored = this.storedColumn(measureId);
    const { weekCount } = this.structure;
    for (const row of scope.rows) {
      const base = row * weekCount;
      for (let week = 0; week < weekCount; week += 1) {
        const value = stored[base + week] as number;
        if (value === value) {
          counts[week] = (counts[week] as number) + 1;
        }
      }
    }
    this.cache.set(key, {
      measureId,
      weightMeasureId: undefined,
      lo: scope.lo,
      hi: scope.hi,
      weekly: counts,
    });
    return counts;
  }

  /**
   * The override flags of a cell (tech spec §8.3 bits 1 and 2): 1 when some leaf of the cell is
   * overridden, plus 2 when every leaf is. 0 for a measure that is not an override.
   */
  public overrideFlags(measureId: string, tuple: readonly number[], period: number): number {
    if (!this.effective.has(measureId)) {
      return 0;
    }
    const { time } = this.structure;
    const lo = time.leafLo[period];
    const hi = time.leafHi[period];
    if (lo === undefined || hi === undefined) {
      throw new RangeError(`unknown period member ${period}`);
    }
    const counts = this.overrideCounts(measureId, tuple);
    let overridden = 0;
    for (let week = lo; week < hi; week += 1) {
      overridden += counts[week] as number;
    }
    if (overridden === 0) {
      return 0;
    }
    const total = this.scope(tuple).rows.length * (hi - lo);
    return overridden === total ? 3 : 1;
  }

  /** Whether a leaf cell is held (D23). */
  public isHeld(measureId: string, row: number, week: number): boolean {
    const held = this.holds.get(measureId);
    return held !== undefined && held.flags[row * this.structure.weekCount + week] === 1;
  }

  /** How many leaf cells of a measure are held. */
  public heldLeafCount(measureId: string): number {
    return this.holds.get(measureId)?.count ?? 0;
  }

  /** The held leaf cells, grouped by measure id, as `{ row, week }` pairs in row-major order. */
  public heldCells(): Map<string, Array<{ row: number; week: number }>> {
    const { weekCount } = this.structure;
    const result = new Map<string, Array<{ row: number; week: number }>>();
    for (const [measureId, { flags, count }] of this.holds) {
      if (count === 0) {
        continue;
      }
      const cells: Array<{ row: number; week: number }> = [];
      for (let at = 0; at < flags.length; at += 1) {
        if (flags[at] === 1) {
          cells.push({ row: Math.floor(at / weekCount), week: at % weekCount });
        }
      }
      result.set(measureId, cells);
    }
    return result;
  }

  /**
   * Sets or clears holds. Idempotent per cell. Holds do not change any value, so no cached
   * aggregate is dropped; only the held-leaf counts of the measures that changed are.
   */
  public applyHoldChanges(changes: readonly HoldChange[]): void {
    if (changes.length === 0) {
      return;
    }
    const { weekCount, rowCount } = this.structure;
    const touched = new Set<string>();
    for (const change of changes) {
      if (!this.plans.has(change.measureId)) {
        throw new RangeError(`unknown measure "${change.measureId}"`);
      }
      if (change.row < 0 || change.row >= rowCount || change.week < 0 || change.week >= weekCount) {
        throw new RangeError(
          `hold of measure "${change.measureId}" is outside the cube (row ${change.row}, week ${change.week})`,
        );
      }
      let held = this.holds.get(change.measureId);
      if (held === undefined) {
        if (!change.held) {
          continue;
        }
        held = { flags: new Uint8Array(rowCount * weekCount), count: 0 };
        this.holds.set(change.measureId, held);
      }
      const at = change.row * weekCount + change.week;
      const was = held.flags[at] === 1;
      if (was === change.held) {
        continue;
      }
      held.flags[at] = change.held ? 1 : 0;
      held.count += change.held ? 1 : -1;
      touched.add(change.measureId);
    }
    for (const measureId of touched) {
      this.holdCounts.deleteWhere((_counts, key) => key.startsWith(`${measureId}|`));
      if (this.holds.get(measureId)?.count === 0) {
        this.holds.delete(measureId);
      }
    }
  }

  /** Replaces the whole hold set, as when it is read from the database. */
  public replaceHolds(
    cells: ReadonlyMap<string, ReadonlyArray<{ row: number; week: number }>>,
  ): void {
    const clear: HoldChange[] = [];
    for (const [measureId, held] of this.holds) {
      if (held.count === 0) {
        continue;
      }
      for (let at = 0; at < held.flags.length; at += 1) {
        if (held.flags[at] === 1) {
          clear.push({
            measureId,
            row: Math.floor(at / this.structure.weekCount),
            week: at % this.structure.weekCount,
            held: false,
          });
        }
      }
    }
    this.applyHoldChanges(clear);
    this.applyHoldChanges(
      [...cells].flatMap(([measureId, list]) =>
        list.map(({ row, week }) => ({ measureId, row, week, held: true })),
      ),
    );
  }

  /** For each week, how many leaves of the scope are held. Zero everywhere without holds. */
  public heldCounts(measureId: string, tuple: readonly number[]): Float64Array {
    const held = this.holds.get(measureId);
    if (held === undefined) {
      return new Float64Array(this.structure.weekCount);
    }
    const key = `${measureId}|${tupleKey(tuple)}`;
    const cached = this.holdCounts.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const { weekCount } = this.structure;
    const counts = new Float64Array(weekCount);
    for (const row of this.scope(tuple).rows) {
      const base = row * weekCount;
      for (let week = 0; week < weekCount; week += 1) {
        if (held.flags[base + week] === 1) {
          counts[week] = (counts[week] as number) + 1;
        }
      }
    }
    this.holdCounts.set(key, counts);
    return counts;
  }

  /**
   * The hold flags of a cell (tech spec §8.3 bits 4 and 8): 4 when some leaf of the cell is
   * held, plus 8 when every leaf is. 0 when no leaf is held.
   */
  public holdFlags(measureId: string, tuple: readonly number[], period: number): number {
    if (this.holds.get(measureId) === undefined) {
      return 0;
    }
    const { time } = this.structure;
    const lo = time.leafLo[period];
    const hi = time.leafHi[period];
    if (lo === undefined || hi === undefined) {
      throw new RangeError(`unknown period member ${period}`);
    }
    const counts = this.heldCounts(measureId, tuple);
    let held = 0;
    for (let week = lo; week < hi; week += 1) {
      held += counts[week] as number;
    }
    if (held === 0) {
      return 0;
    }
    return held === this.scope(tuple).rows.length * (hi - lo) ? 12 : 4;
  }

  /**
   * The leaf scope of a member tuple: one member index per cube dimension, at any level.
   * Binary-searches the first dimension for a contiguous slice, then filters by the others.
   */
  public resolveScope(tuple: readonly number[]): Int32Array {
    return this.scope(tuple).rows;
  }

  /** The value of a cell: a member tuple and a period (a member index of the time dimension). */
  public cell(measureId: string, tuple: readonly number[], period: number): number | null {
    const { time } = this.structure;
    const lo = time.leafLo[period];
    const hi = time.leafHi[period];
    if (lo === undefined || hi === undefined) {
      throw new RangeError(`unknown period member ${period}`);
    }
    return this.cellOverWeeks(measureId, tuple, lo, hi);
  }

  /** The value of a cell over the weeks `[weekLo, weekHi)`. */
  public cellOverWeeks(
    measureId: string,
    tuple: readonly number[],
    weekLo: number,
    weekHi: number,
  ): number | null {
    const plan = this.planFor(measureId);
    const scope = this.scope(tuple);
    if (weekLo < 0 || weekHi > this.structure.weekCount || weekLo > weekHi) {
      throw new RangeError(`weeks [${weekLo}, ${weekHi}) are outside the horizon`);
    }
    if (plan.fastRule !== undefined) {
      return finalizeRange(this.partials(plan, tuple, scope), weekLo, weekHi);
    }
    const key = `${measureId}|c|${tupleKey(tuple)}|${weekLo}-${weekHi}`;
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.cell !== undefined) {
      return cached.cell;
    }
    const result = reduceCells(
      this.cellSet(plan, scope, weekLo, weekHi),
      this.dimensionCount,
      plan.runs,
    );
    this.cache.set(key, {
      measureId,
      weightMeasureId: plan.weightMeasureId,
      lo: scope.lo,
      hi: scope.hi,
      cell: result,
    });
    return result;
  }

  /**
   * The weekly vector of a scope: the value of every week, NaN for no data. All the period
   * columns of a row come out of one vector (tech spec §6.3 step 3).
   */
  public weeklyVector(measureId: string, tuple: readonly number[]): Float64Array {
    const plan = this.planFor(measureId);
    const scope = this.scope(tuple);
    if (plan.fastRule !== undefined) {
      const key = `${measureId}|v|${tupleKey(tuple)}`;
      const cached = this.cache.get(key);
      if (cached?.weekly !== undefined) {
        return cached.weekly;
      }
      const weekly = finalizeWeeks(this.partials(plan, tuple, scope));
      this.cache.set(key, {
        measureId,
        weightMeasureId: plan.weightMeasureId,
        lo: scope.lo,
        hi: scope.hi,
        weekly,
      });
      return weekly;
    }
    const key = `${measureId}|g|${tupleKey(tuple)}`;
    const cached = this.cache.get(key);
    if (cached?.weekly !== undefined) {
      return cached.weekly;
    }
    const weekly = new Float64Array(this.structure.weekCount);
    for (let week = 0; week < weekly.length; week += 1) {
      weekly[week] =
        reduceCells(this.cellSet(plan, scope, week, week + 1), this.dimensionCount, plan.runs) ??
        Number.NaN;
    }
    this.cache.set(key, {
      measureId,
      weightMeasureId: plan.weightMeasureId,
      lo: scope.lo,
      hi: scope.hi,
      weekly,
    });
    return weekly;
  }

  /**
   * Applies base-cell changes and drops every cached aggregate whose scope overlaps them on all
   * dimensions (an O(dimensions) range check per entry). Aggregates that use a changed measure
   * as their weight are dropped too, so a `weightedAverage` never serves a stale value. Resolved
   * scopes depend on intersections only, so they stay.
   */
  public applyEdits(edits: readonly CellEdit[]): void {
    if (edits.length === 0) {
      return;
    }
    const { stride, weekCount } = this.structure;
    const low = new Int32Array(stride).fill(Number.MAX_SAFE_INTEGER);
    const high = new Int32Array(stride).fill(-1);
    const measures = new Set<string>();
    for (const edit of edits) {
      if (
        edit.row < 0 ||
        edit.row >= this.structure.rowCount ||
        edit.week < 0 ||
        edit.week >= weekCount
      ) {
        throw new RangeError(
          `edit of measure "${edit.measureId}" is outside the cube (row ${edit.row}, week ${edit.week})`,
        );
      }
      const column = this.storedColumn(edit.measureId);
      if (edit.value !== null && !Number.isFinite(edit.value)) {
        throw new RangeError('an edited value must be a finite number or null');
      }
      const at = edit.row * weekCount + edit.week;
      column[at] = edit.value ?? Number.NaN;
      measures.add(edit.measureId);
      this.syncEffective(edit.measureId, at, measures);
      for (let d = 0; d < stride; d += 1) {
        const position = this.structure.positions[edit.row * stride + d] as number;
        if (position < (low[d] as number)) {
          low[d] = position;
        }
        if (position > (high[d] as number)) {
          high[d] = position;
        }
      }
    }
    this.cache.deleteWhere((entry) => {
      if (
        !measures.has(entry.measureId) &&
        !(entry.weightMeasureId !== undefined && measures.has(entry.weightMeasureId))
      ) {
        return false;
      }
      for (let d = 0; d < stride; d += 1) {
        if (
          (entry.hi[d] as number) <= (low[d] as number) ||
          (entry.lo[d] as number) > (high[d] as number)
        ) {
          return false;
        }
      }
      return true;
    });
  }

  /** Number of cached aggregates, for diagnostics and tests. */
  public get cachedAggregates(): number {
    return this.cache.size;
  }

  private planFor(measureId: string): MeasurePlan {
    const plan = this.plans.get(measureId);
    if (plan === undefined) {
      throw new RangeError(`unknown measure "${measureId}"`);
    }
    return plan;
  }

  /** The values aggregates are built from: effective for an override measure, stored otherwise. */
  private column(measureId: string): Float64Array {
    const column = this.effective.get(measureId) ?? this.values.get(measureId);
    if (column === undefined) {
      throw new RangeError(`unknown measure "${measureId}"`);
    }
    return column;
  }

  /** The values as stored and persisted (the overrides of an override measure). */
  private storedColumn(measureId: string): Float64Array {
    const column = this.values.get(measureId);
    if (column === undefined) {
      throw new RangeError(`unknown measure "${measureId}"`);
    }
    return column;
  }

  /**
   * Keeps the effective columns in step after the stored cell `at` of a measure changed: an
   * override measure shows its override or else the baseline; a baseline change reaches the
   * leaves of its override measures that have no override. Marks the measures it touched.
   */
  private syncEffective(measureId: string, at: number, touched: Set<string>): void {
    const effective = this.effective.get(measureId);
    if (effective !== undefined) {
      const override = (this.values.get(measureId) as Float64Array)[at] as number;
      const baselineId = this.plans.get(measureId)?.measure.overrideOf as string;
      effective[at] =
        override === override
          ? override
          : ((this.values.get(baselineId) as Float64Array)[at] as number);
    }
    const stored = (this.values.get(measureId) as Float64Array)[at] as number;
    for (const dependent of this.overridesOfBaseline.get(measureId) ?? []) {
      if (
        !(
          (this.values.get(dependent) as Float64Array)[at] ===
          (this.values.get(dependent) as Float64Array)[at]
        )
      ) {
        (this.effective.get(dependent) as Float64Array)[at] = stored;
      }
      touched.add(dependent);
    }
  }

  private scope(tuple: readonly number[]): Scope {
    const { stride, dimensions, positions, rowCount } = this.structure;
    if (tuple.length !== stride) {
      throw new RangeError(`a scope needs ${stride} members, got ${tuple.length}`);
    }
    const key = tupleKey(tuple);
    const cached = this.scopes.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const lo = new Int32Array(stride);
    const hi = new Int32Array(stride);
    for (let d = 0; d < stride; d += 1) {
      const member = tuple[d] as number;
      const dimension = dimensions[d];
      const from = dimension?.leafLo[member];
      const to = dimension?.leafHi[member];
      if (from === undefined || to === undefined) {
        throw new RangeError(
          `unknown member ${member} in dimension "${this.structure.dimensionIds[d]}"`,
        );
      }
      lo[d] = from;
      hi[d] = to;
    }
    // Rows are sorted by the first dimension: binary-search the slice [start, end).
    let start = lowerBound(positions, stride, rowCount, lo[0] as number);
    const end = lowerBound(positions, stride, rowCount, hi[0] as number);
    const found = new Int32Array(Math.max(end - start, 0));
    let count = 0;
    for (; start < end; start += 1) {
      let inside = true;
      for (let d = 1; d < stride && inside; d += 1) {
        const position = positions[start * stride + d] as number;
        inside = position >= (lo[d] as number) && position < (hi[d] as number);
      }
      if (inside) {
        found[count] = start;
        count += 1;
      }
    }
    const scope: Scope = { rows: found.slice(0, count), lo, hi };
    this.scopes.set(key, scope);
    return scope;
  }

  private partials(plan: MeasurePlan, tuple: readonly number[], scope: Scope): WeeklyPartials {
    const key = `${plan.measure.id}|p|${tupleKey(tuple)}`;
    const cached = this.cache.get(key);
    if (cached?.partials !== undefined) {
      return cached.partials;
    }
    const fastRule = plan.fastRule as FastRule;
    const weights =
      plan.weightMeasureId === undefined ? undefined : this.column(plan.weightMeasureId);
    const partials = reduceWeekly(
      fastRule,
      scope.rows,
      this.structure.weekCount,
      this.column(plan.measure.id),
      weights,
    );
    this.cache.set(key, {
      measureId: plan.measure.id,
      weightMeasureId: plan.weightMeasureId,
      lo: scope.lo,
      hi: scope.hi,
      partials,
    });
    return partials;
  }

  /** Every (intersection, week) cell of a scope and week range, with coordinates. */
  private cellSet(plan: MeasurePlan, scope: Scope, weekLo: number, weekHi: number): CellSet {
    const { stride, weekCount, positions } = this.structure;
    const width = stride + 1;
    const weeks = weekHi - weekLo;
    const count = scope.rows.length * weeks;
    const coordinates = new Int32Array(count * width);
    const values = new Float64Array(count);
    const weights = new Float64Array(count).fill(Number.NaN);
    const column = this.column(plan.measure.id);
    const weightColumn =
      plan.weightMeasureId === undefined ? undefined : this.column(plan.weightMeasureId);
    let at = 0;
    for (const row of scope.rows) {
      for (let week = weekLo; week < weekHi; week += 1) {
        for (let d = 0; d < stride; d += 1) {
          coordinates[at * width + d] = positions[row * stride + d] as number;
        }
        coordinates[at * width + stride] = week;
        values[at] = column[row * weekCount + week] as number;
        if (weightColumn !== undefined) {
          weights[at] = weightColumn[row * weekCount + week] as number;
        }
        at += 1;
      }
    }
    return { count, coordinates, values, weights };
  }
}

function usesWeights(plan: EvaluationPlan): boolean {
  return plan.mode === 'single-pass'
    ? plan.rule === 'weightedAverage'
    : plan.steps.some((step) => step.rule === 'weightedAverage');
}

function tupleKey(tuple: readonly number[]): string {
  return tuple.join(',');
}

/** First row whose first-dimension position is >= `target`. */
function lowerBound(
  positions: Int32Array,
  stride: number,
  rowCount: number,
  target: number,
): number {
  let low = 0;
  let high = rowCount;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((positions[middle * stride] as number) < target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/**
 * Turns a plan into reduction runs over dimension numbers (cube dimensions 0..n-1, time n).
 * Consecutive steps with the same unordered rule are fused into one run.
 */
function buildRuns(plan: EvaluationPlan, structure: CubeStructure): ReductionRun[] {
  const numberOf = (dimensionId: string): number =>
    dimensionId === structure.timeDimensionId
      ? structure.stride
      : structure.dimensionIds.indexOf(dimensionId);
  if (plan.mode === 'single-pass') {
    return [{ dims: plan.dimensionIds.map(numberOf), aggregator: plan.aggregator }];
  }
  const runs: Array<{ dims: number[]; aggregator: ReductionRun['aggregator']; rule: string }> = [];
  for (const step of plan.steps) {
    const previous = runs[runs.length - 1];
    if (previous !== undefined && previous.rule === step.rule && !step.aggregator.ordered) {
      previous.dims.push(numberOf(step.dimensionId));
    } else {
      runs.push({
        dims: [numberOf(step.dimensionId)],
        aggregator: step.aggregator,
        rule: step.rule,
      });
    }
  }
  return runs.map(({ dims, aggregator }) => ({ dims, aggregator }));
}
