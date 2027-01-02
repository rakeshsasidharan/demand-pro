import {
  createAggregatorRegistry,
  planEvaluation,
  type AggregatorRegistry,
  type EvaluationPlan,
} from '@demandpro/aggregation';
import type { Aggregation, RowPath } from '@demandpro/domain';
import {
  finalizeRange,
  finalizeWeeks,
  isFastRule,
  reduceWeekly,
  type FastRule,
  type WeeklyPartials,
} from '../cube/fast_path';
import { reduceCells, type CellSet, type ReductionRun } from '../cube/general_path';
import { LruCache } from '../cube/lru';
import type { AttributeCubeStructure, ResolvedStep } from './structure';

export interface AttributeCubeMeasure {
  readonly id: string;
  readonly aggregation: Aggregation;
  /**
   * D21: the id of the baseline measure when this measure overrides one. Its values are then the
   * sparse overrides (NaN = none); aggregates read the effective values (override, else baseline).
   */
  readonly overrideOf?: string | undefined;
}

export interface AttributeCubeOptions {
  readonly registry?: AggregatorRegistry;
  /** Resolved scopes kept, keyed by the path's steps sorted by attribute id. Default 5000. */
  readonly scopeCacheSize?: number;
  /** Cached weekly vectors and general-path cells. Default 5000. */
  readonly valueCacheSize?: number;
  /** Evaluates every measure with the general path, even when the fast path applies. */
  readonly forceGeneralPath?: boolean;
}

/** One change to a base cell. A null value clears the cell. */
export interface CellChange {
  readonly measureId: string;
  readonly row: number;
  readonly week: number;
  readonly value: number | null;
}

export interface Scope {
  readonly steps: readonly ResolvedStep[];
  readonly rows: Int32Array;
}

interface CachedValue {
  readonly measureId: string;
  readonly weightMeasureId: string | undefined;
  readonly steps: readonly ResolvedStep[];
  readonly weekly?: Float64Array;
  readonly partials?: WeeklyPartials;
  readonly cell?: number | null;
}

interface MeasurePlan {
  readonly measure: AttributeCubeMeasure;
  readonly plan: EvaluationPlan;
  readonly fastRule: FastRule | undefined;
  readonly weightMeasureId: string | undefined;
  readonly runs: readonly ReductionRun[];
}

/** The key of a path's steps sorted by attribute id, so the order of a path never matters. */
export function scopeKey(steps: readonly ResolvedStep[]): string {
  return [...steps]
    .sort((a, b) => (a.attributeId < b.attributeId ? -1 : a.attributeId > b.attributeId ? 1 : 0))
    .map((step) => `${step.attributeId}=${String(step.value)}`)
    .join('|');
}

/**
 * The values of one scenario of one cube on the attribute model (tech spec §6.3). Base values
 * are `rowCount × weekCount` arrays per measure, NaN for null. Aggregates are never stored: each
 * is derived from base cells and cached by (measure, scope), then dropped when an edit may
 * overlap it.
 */
export class AttributeScenarioCube {
  public readonly dimensionCount: number;
  private readonly values = new Map<string, Float64Array>();
  /** Effective columns (override, else baseline) of the override measures. */
  private readonly effective = new Map<string, Float64Array>();
  /** Override measures by the id of their baseline. */
  private readonly overridesOfBaseline = new Map<string, string[]>();
  private currentVersion = 0;
  private readonly plans = new Map<string, MeasurePlan>();
  private readonly scopes: LruCache<string, Int32Array>;
  private readonly cache: LruCache<string, CachedValue>;
  private readonly forceGeneral: boolean;
  /** Held leaf cells (D23), `measure|row|week`. */
  private readonly held = new Set<string>();

  public constructor(
    public readonly structure: AttributeCubeStructure,
    measures: readonly AttributeCubeMeasure[],
    values: ReadonlyMap<string, Float64Array>,
    options: AttributeCubeOptions = {},
  ) {
    this.dimensionCount = structure.stride + 1;
    this.forceGeneral = options.forceGeneralPath === true;
    this.scopes = new LruCache(options.scopeCacheSize ?? 5000);
    this.cache = new LruCache(options.valueCacheSize ?? 5000);
    const registry = options.registry ?? createAggregatorRegistry();
    const expected = structure.rowCount * structure.weekCount;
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
        effective[at] = Number.isNaN(override) ? (baseline[at] as number) : override;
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
      const weighted = usesWeights(plan);
      if (weightMeasureId !== undefined && weighted && !this.values.has(weightMeasureId)) {
        throw new RangeError(
          `measure "${measure.id}" is weighted by "${weightMeasureId}", which is not loaded`,
        );
      }
      this.plans.set(measure.id, {
        measure,
        plan,
        fastRule:
          !this.forceGeneral && plan.mode === 'single-pass' && isFastRule(plan.rule)
            ? plan.rule
            : undefined,
        weightMeasureId: weighted ? weightMeasureId : undefined,
        runs: buildRuns(plan, structure),
      });
    }
  }

  public measureIds(): string[] {
    return [...this.values.keys()];
  }

  /** Changes applied since construction; the replica pairs it with the scenario version. */
  public get version(): number {
    return this.currentVersion;
  }

  public set version(value: number) {
    this.currentVersion = value;
  }

  /** Bytes held by the stored and effective value arrays and the positions. */
  public memoryBytes(): number {
    let bytes = this.structure.positions.byteLength;
    for (const column of this.values.values()) {
      bytes += column.byteLength;
    }
    for (const column of this.effective.values()) {
      bytes += column.byteLength;
    }
    return bytes;
  }

  public get cachedAggregates(): number {
    return this.cache.size;
  }

  /**
   * The stored value of a base cell, or null. For an override measure it is the override (null
   * when the leaf has none): what edits write and what is persisted.
   */
  public baseValue(measureId: string, row: number, week: number): number | null {
    const value = this.storedColumn(measureId)[row * this.structure.weekCount + week] as number;
    return Number.isNaN(value) ? null : value;
  }

  /** The value of a leaf as aggregates see it: the override if there is one, else the baseline. */
  public effectiveValue(measureId: string, row: number, week: number): number | null {
    const value = this.column(measureId)[row * this.structure.weekCount + week] as number;
    return Number.isNaN(value) ? null : value;
  }

  /** The baseline measure of an override measure, or undefined. */
  public baselineOf(measureId: string): string | undefined {
    return this.effective.has(measureId)
      ? this.plans.get(measureId)?.measure.overrideOf
      : undefined;
  }

  /** Whether the measure overrides a baseline (D21). */
  public isOverrideMeasure(measureId: string): boolean {
    return this.effective.has(measureId);
  }

  /** How many leaves under a scope and weeks carry an override (D21); 0 for a measure with none. */
  public overrideCount(measureId: string, scope: Scope, weekLo: number, weekHi: number): number {
    if (!this.effective.has(measureId)) {
      return 0;
    }
    const stored = this.storedColumn(measureId);
    const { weekCount } = this.structure;
    let overridden = 0;
    for (const row of scope.rows) {
      for (let week = weekLo; week < weekHi; week += 1) {
        overridden += Number.isNaN(stored[row * weekCount + week] as number) ? 0 : 1;
      }
    }
    return overridden;
  }

  /**
   * The override bits of a cell (tech spec §8.3): 1 when some leaf in the scope and weeks is
   * overridden, 3 when every leaf is, 0 when none is or the measure is no override.
   */
  public overrideFlags(measureId: string, scope: Scope, weekLo: number, weekHi: number): number {
    const overridden = this.overrideCount(measureId, scope, weekLo, weekHi);
    if (overridden === 0) {
      return 0;
    }
    return overridden === scope.rows.length * (weekHi - weekLo) ? 3 : 1;
  }

  /** Every held leaf, by measure id. */
  public heldCells(): Map<string, { row: number; week: number }[]> {
    const byMeasure = new Map<string, { row: number; week: number }[]>();
    for (const key of this.held) {
      const [measureId, row, week] = key.split('|') as [string, string, string];
      const cells = byMeasure.get(measureId) ?? [];
      cells.push({ row: Number(row), week: Number(week) });
      byMeasure.set(measureId, cells);
    }
    for (const cells of byMeasure.values()) {
      cells.sort((a, b) => a.row - b.row || a.week - b.week);
    }
    return byMeasure;
  }

  /** Replaces the hold set, as a base load does. */
  public replaceHolds(
    holds: ReadonlyMap<string, readonly { readonly row: number; readonly week: number }[]>,
  ): void {
    this.held.clear();
    for (const [measureId, cells] of holds) {
      this.column(measureId);
      for (const cell of cells) {
        this.held.add(holdKey(measureId, cell.row, cell.week));
      }
    }
  }

  public isHeld(measureId: string, row: number, week: number): boolean {
    return this.held.has(holdKey(measureId, row, week));
  }

  public heldLeafCount(measureId: string): number {
    let count = 0;
    for (const key of this.held) {
      if (key.startsWith(`${measureId}|`)) {
        count += 1;
      }
    }
    return count;
  }

  /** Marks or releases held leaf cells; a hold never changes a value, so no cache is dropped. */
  public applyHoldChanges(
    changes: readonly { measureId: string; row: number; week: number; held: boolean }[],
  ): void {
    for (const change of changes) {
      this.column(change.measureId);
      const key = holdKey(change.measureId, change.row, change.week);
      if (change.held) {
        this.held.add(key);
      } else {
        this.held.delete(key);
      }
    }
  }

  /** How many leaves under a scope and weeks are held (D23). */
  public holdCount(measureId: string, scope: Scope, weekLo: number, weekHi: number): number {
    let held = 0;
    for (const row of scope.rows) {
      for (let week = weekLo; week < weekHi; week += 1) {
        held += this.isHeld(measureId, row, week) ? 1 : 0;
      }
    }
    return held;
  }

  /**
   * The hold bits of a cell (D23): 4 when some leaf in the scope and weeks is held, 12 when every
   * leaf is, 0 when none is.
   */
  public holdFlags(measureId: string, scope: Scope, weekLo: number, weekHi: number): number {
    const held = this.holdCount(measureId, scope, weekLo, weekHi);
    if (held === 0) {
      return 0;
    }
    return held === scope.rows.length * (weekHi - weekLo) ? 12 : 4;
  }

  /**
   * Holds or releases every open leaf (not in a closed week) under a scope and weeks. Returns
   * how many leaves it addressed.
   */
  public holdLeaves(
    measureId: string,
    scope: Scope,
    weekLo: number,
    weekHi: number,
    lockedWeekCount: number,
    held: boolean,
  ): number {
    const changes: { measureId: string; row: number; week: number; held: boolean }[] = [];
    for (const row of scope.rows) {
      for (let week = Math.max(weekLo, lockedWeekCount); week < weekHi; week += 1) {
        changes.push({ measureId, row, week, held });
      }
    }
    this.applyHoldChanges(changes);
    return changes.length;
  }

  /**
   * The intersection rows of a row path: the steps on the cube's dimensions only (D15). With no
   * step it is every row; otherwise the shortest posting list among the steps, filtered by the
   * others (one array lookup per step). Cached by the steps sorted by attribute id.
   */
  public resolveScope(path: RowPath): Scope {
    const steps = this.structure.resolvePath(path);
    return { steps, rows: this.rowsOf(steps) };
  }

  public rowsOf(steps: readonly ResolvedStep[]): Int32Array {
    if (steps.length === 0) {
      return this.structure.allRows;
    }
    const key = scopeKey(steps);
    const cached = this.scopes.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let shortest = this.structure.posting(steps[0] as ResolvedStep);
    let shortestAt = 0;
    for (let at = 1; at < steps.length; at += 1) {
      const posting = this.structure.posting(steps[at] as ResolvedStep);
      if (posting.length < shortest.length) {
        shortest = posting;
        shortestAt = at;
      }
    }
    const others = steps.filter((_, at) => at !== shortestAt);
    let rows = shortest;
    if (others.length > 0) {
      const kept: number[] = [];
      for (const row of shortest) {
        if (others.every((step) => this.structure.matches(row, step))) {
          kept.push(row);
        }
      }
      rows = Int32Array.from(kept);
    }
    this.scopes.set(key, rows);
    return rows;
  }

  /** The value of a cell: a row path and a period member id. */
  public cell(measureId: string, path: RowPath, periodId: string): number | null {
    const weeks = this.structure.periodWeeks.get(periodId);
    if (weeks === undefined) {
      throw new RangeError(`unknown period member ${periodId}`);
    }
    return this.cellOverWeeks(measureId, this.resolveScope(path), weeks[0], weeks[1]);
  }

  public cellOverWeeks(
    measureId: string,
    scope: Scope,
    weekLo: number,
    weekHi: number,
  ): number | null {
    const plan = this.planFor(measureId);
    if (weekLo < 0 || weekHi > this.structure.weekCount || weekLo > weekHi) {
      throw new RangeError(`weeks [${weekLo}, ${weekHi}) are outside the horizon`);
    }
    if (plan.fastRule !== undefined) {
      return finalizeRange(this.partials(plan, scope), weekLo, weekHi);
    }
    const key = `${measureId}|c|${scopeKey(scope.steps)}|${weekLo}-${weekHi}`;
    const cached = this.cache.get(key);
    if (cached?.cell !== undefined) {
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
      steps: scope.steps,
      cell: result,
    });
    return result;
  }

  /** The weekly vector of a scope: NaN for no data. All period columns come out of one vector. */
  public weeklyVector(measureId: string, scope: Scope): Float64Array {
    const plan = this.planFor(measureId);
    const key = `${measureId}|${plan.fastRule === undefined ? 'g' : 'v'}|${scopeKey(scope.steps)}`;
    const cached = this.cache.get(key);
    if (cached?.weekly !== undefined) {
      return cached.weekly;
    }
    let weekly: Float64Array;
    if (plan.fastRule !== undefined) {
      weekly = finalizeWeeks(this.partials(plan, scope));
    } else {
      weekly = new Float64Array(this.structure.weekCount);
      for (let week = 0; week < weekly.length; week += 1) {
        weekly[week] =
          reduceCells(this.cellSet(plan, scope, week, week + 1), this.dimensionCount, plan.runs) ??
          Number.NaN;
      }
    }
    this.cache.set(key, {
      measureId,
      weightMeasureId: plan.weightMeasureId,
      steps: scope.steps,
      weekly,
    });
    return weekly;
  }

  /**
   * Applies base-cell changes and drops every cached aggregate that may overlap them. With the
   * edit's scope (`editedSteps`) the test is the conservative path overlap of tech spec §6.3,
   * O(path length) per entry: an entry is kept only when the two scopes cannot share a cell, so
   * a stale entry is never kept. Without it, the changed rows are tested exactly (and a large
   * set of rows drops every entry of the measure). A measure used as another's weight drops the
   * dependent entries too.
   */
  public applyChanges(changes: readonly CellChange[], editedSteps?: readonly ResolvedStep[]): void {
    if (changes.length === 0) {
      return;
    }
    const { weekCount } = this.structure;
    const touched = new Set<string>();
    for (const change of changes) {
      const column = this.storedColumn(change.measureId);
      const at = change.row * weekCount + change.week;
      column[at] = change.value ?? Number.NaN;
      touched.add(change.measureId);
      this.syncEffective(change.measureId, at, touched);
    }
    this.currentVersion += 1;
    const rows = [...new Set(changes.map((change) => change.row))];
    this.cache.deleteWhere((entry) => {
      if (!touched.has(entry.measureId) && !touched.has(entry.weightMeasureId ?? '')) {
        return false;
      }
      if (editedSteps !== undefined) {
        return this.mayOverlap(entry.steps, editedSteps);
      }
      return rows.length > 64 || rows.some((row) => this.rowInScope(row, entry.steps));
    });
  }

  /** Whether an intersection row can be in the scope of `steps` (exact for a single row). */
  public rowInScope(row: number, steps: readonly ResolvedStep[]): boolean {
    return steps.every((step) => this.structure.matches(row, step));
  }

  /**
   * The conservative overlap test between two row paths: false only when some attribute is on
   * both with different values, or a main item and an attribute value of its dimension disagree.
   * A main item has one value per attribute, so no cell is in both then.
   */
  public mayOverlap(a: readonly ResolvedStep[], b: readonly ResolvedStep[]): boolean {
    for (const left of a) {
      for (const right of b) {
        if (left.attributeId === right.attributeId) {
          if (left.value !== right.value) {
            return false;
          }
        } else if (left.dimension === right.dimension) {
          if (left.mainItem && !right.mainItem) {
            if (this.structure.valuePosition(right.attributeId, left.value) !== right.value) {
              return false;
            }
          } else if (!left.mainItem && right.mainItem) {
            if (this.structure.valuePosition(left.attributeId, right.value) !== left.value) {
              return false;
            }
          }
        }
      }
    }
    return true;
  }

  public planFor(measureId: string): MeasurePlan {
    const plan = this.plans.get(measureId);
    if (plan === undefined) {
      throw new RangeError(`unknown measure "${measureId}"`);
    }
    return plan;
  }

  /** The values aggregates read: effective for an override measure, stored otherwise. */
  public column(measureId: string): Float64Array {
    const column = this.effective.get(measureId) ?? this.values.get(measureId);
    if (column === undefined) {
      throw new RangeError(`unknown measure "${measureId}"`);
    }
    return column;
  }

  /** The values as stored and persisted (the overrides of an override measure). */
  public storedColumn(measureId: string): Float64Array {
    const column = this.values.get(measureId);
    if (column === undefined) {
      throw new RangeError(`unknown measure "${measureId}"`);
    }
    return column;
  }

  /**
   * Keeps the effective columns in step after stored cell `at` of a measure changed: an override
   * measure shows its override or else the baseline, and a baseline change reaches the leaves of
   * its override measures that have no override. Marks the measures it touched.
   */
  private syncEffective(measureId: string, at: number, touched: Set<string>): void {
    const effective = this.effective.get(measureId);
    if (effective !== undefined) {
      const override = (this.values.get(measureId) as Float64Array)[at] as number;
      const baselineId = this.plans.get(measureId)?.measure.overrideOf as string;
      effective[at] = Number.isNaN(override)
        ? ((this.values.get(baselineId) as Float64Array)[at] as number)
        : override;
    }
    const stored = (this.values.get(measureId) as Float64Array)[at] as number;
    for (const dependent of this.overridesOfBaseline.get(measureId) ?? []) {
      if (Number.isNaN((this.values.get(dependent) as Float64Array)[at] as number)) {
        (this.effective.get(dependent) as Float64Array)[at] = stored;
      }
      touched.add(dependent);
    }
  }

  private partials(plan: MeasurePlan, scope: Scope): WeeklyPartials {
    const key = `${plan.measure.id}|p|${scopeKey(scope.steps)}`;
    const cached = this.cache.get(key);
    if (cached?.partials !== undefined) {
      return cached.partials;
    }
    const partials = reduceWeekly(
      plan.fastRule as FastRule,
      scope.rows,
      this.structure.weekCount,
      this.column(plan.measure.id),
      plan.weightMeasureId === undefined ? undefined : this.column(plan.weightMeasureId),
    );
    this.cache.set(key, {
      measureId: plan.measure.id,
      weightMeasureId: plan.weightMeasureId,
      steps: scope.steps,
      partials,
    });
    return partials;
  }

  private cellSet(plan: MeasurePlan, scope: Scope, weekLo: number, weekHi: number): CellSet {
    const { stride, weekCount, positions } = this.structure;
    const width = stride + 1;
    const count = scope.rows.length * (weekHi - weekLo);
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

function holdKey(measureId: string, row: number, week: number): string {
  return `${measureId}|${String(row)}|${String(week)}`;
}

function usesWeights(plan: EvaluationPlan): boolean {
  return plan.mode === 'single-pass'
    ? plan.rule === 'weightedAverage'
    : plan.steps.some((step) => step.rule === 'weightedAverage');
}

function buildRuns(plan: EvaluationPlan, structure: AttributeCubeStructure): ReductionRun[] {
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
