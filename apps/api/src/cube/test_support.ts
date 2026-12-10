import type { Aggregation, CompactMembers } from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import { ScenarioCube, type CubeMeasure, type ScenarioCubeOptions } from './scenario_cube';
import { buildCubeStructure, type CubeStructure } from './structure';

/** Test support: small deterministic generators for cubes of any shape. */

/** mulberry32: a tiny seeded PRNG, so a failing seed can be replayed. */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A random tree under the system root "ALL" (member 0). `maxDepth` levels below the root; each
 * node has 1..`maxFanOut` children or, raggedly, stops early. Member ids are their indexes.
 */
export function randomMembers(
  random: () => number,
  maxDepth: number,
  maxFanOut: number,
): CompactMembers {
  const parent: number[] = [-1];
  const level: number[] = [0];
  const sort: number[] = [0];
  const queue: number[] = [0];
  while (queue.length > 0) {
    const node = queue.shift() as number;
    const depth = level[node] as number;
    if (depth >= maxDepth || (depth > 0 && random() < 0.25)) {
      continue;
    }
    const children = 1 + Math.floor(random() * maxFanOut);
    for (let child = 0; child < children; child += 1) {
      parent.push(node);
      level.push(depth + 1);
      sort.push(child + 1);
      queue.push(parent.length - 1);
    }
  }
  const hasChild = new Set(parent);
  return {
    ids: parent.map((_, index) => String(index)),
    codes: parent.map((_, index) => `M${index}`),
    names: parent.map((_, index) => `Member ${index}`),
    parentIndex: parent,
    levelIndex: level,
    sortOrder: sort,
    isLeaf: parent.map((_, index) => !hasChild.has(index)),
  };
}

/** A time axis: root, `years` years, each with `weeksPerYear` consecutive weeks. */
export function timeMembers(years: number, weeksPerYear: number): CompactMembers {
  const parent: number[] = [-1];
  const level: number[] = [0];
  const sort: number[] = [0];
  for (let year = 0; year < years; year += 1) {
    parent.push(0);
    level.push(1);
    sort.push(year + 1);
  }
  for (let year = 0; year < years; year += 1) {
    for (let week = 0; week < weeksPerYear; week += 1) {
      parent.push(1 + year);
      level.push(2);
      sort.push(week + 1);
    }
  }
  const hasChild = new Set(parent);
  return {
    ids: parent.map((_, index) => `t${index}`),
    codes: parent.map((_, index) => `T${index}`),
    names: parent.map((_, index) => `Period ${index}`),
    parentIndex: parent,
    levelIndex: level,
    sortOrder: sort,
    isLeaf: parent.map((_, index) => !hasChild.has(index)),
  };
}

export interface RandomCube {
  readonly structure: CubeStructure;
  readonly dimensions: readonly DimensionIndex[];
  readonly time: DimensionIndex;
  readonly measures: readonly CubeMeasure[];
  readonly values: Map<string, Float64Array>;
  /** Builds a fresh cube over copies of the values (so edits do not leak between cubes). */
  cube(options?: ScenarioCubeOptions): ScenarioCube;
}

export interface RandomCubeOptions {
  readonly seed: number;
  readonly dimensionCount?: number;
  readonly maxDepth?: number;
  readonly maxFanOut?: number;
  readonly years?: number;
  readonly weeksPerYear?: number;
  /** Share of leaf combinations that become intersections. Default 0.6. */
  readonly density?: number;
  /** Aim for about this many intersections instead of using `density`. */
  readonly targetRows?: number;
  /** Share of base cells that are null. Default 0.2. */
  readonly nullShare?: number;
  readonly aggregations: Readonly<Record<string, Aggregation>>;
}

export function randomCube(options: RandomCubeOptions): RandomCube {
  const random = prng(options.seed);
  const dimensionCount = options.dimensionCount ?? 2;
  const dimensions = Array.from({ length: dimensionCount }, () =>
    buildDimensionIndex(randomMembers(random, options.maxDepth ?? 3, options.maxFanOut ?? 3)),
  );
  const time = buildDimensionIndex(timeMembers(options.years ?? 2, options.weeksPerYear ?? 6));
  const intersections: Array<{ id: string; positions: number[] }> = [];
  const total = dimensions.reduce((product, dimension) => product * dimension.leafCount, 1);
  const density =
    options.targetRows === undefined
      ? (options.density ?? 0.6)
      : Math.min(1, options.targetRows / total);
  for (let combination = 0; combination < total; combination += 1) {
    if (random() >= density) {
      continue;
    }
    let rest = combination;
    const positions = dimensions.map((dimension) => {
      const position = rest % dimension.leafCount;
      rest = Math.floor(rest / dimension.leafCount);
      return position;
    });
    intersections.push({ id: `i${combination}`, positions });
  }
  if (intersections.length === 0) {
    intersections.push({ id: 'i0', positions: dimensions.map(() => 0) });
  }
  const structure = buildCubeStructure({
    cubeId: 'cube',
    dimensionIds: dimensions.map((_, index) => `d${index}`),
    timeDimensionId: 'time',
    dimensions,
    time,
    intersections,
  });
  const measures: CubeMeasure[] = Object.entries(options.aggregations).map(([id, aggregation]) => ({
    id,
    aggregation,
  }));
  const values = new Map<string, Float64Array>();
  for (const measure of measures) {
    const column = new Float64Array(structure.rowCount * structure.weekCount);
    for (let index = 0; index < column.length; index += 1) {
      column[index] =
        random() < (options.nullShare ?? 0.2) ? Number.NaN : Math.floor(random() * 50);
    }
    values.set(measure.id, column);
  }
  return {
    structure,
    dimensions,
    time,
    measures,
    values,
    cube: (cubeOptions) =>
      new ScenarioCube(
        structure,
        measures,
        new Map([...values].map(([id, column]) => [id, Float64Array.from(column)])),
        cubeOptions,
      ),
  };
}

/** A random member tuple (one member index per cube dimension), any level. */
export function randomTuple(random: () => number, dimensions: readonly DimensionIndex[]): number[] {
  return dimensions.map((dimension) => Math.floor(random() * dimension.size));
}

export function sumRule(): Aggregation {
  return { default: 'sum' };
}
