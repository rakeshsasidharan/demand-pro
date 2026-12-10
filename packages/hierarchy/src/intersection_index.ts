import { decodeIntersections, type CompactIntersections } from '@demandpro/domain';
import type { DimensionIndex } from './dimension_index';

/** One cube's valid leaf combinations, as decoded from the compact payload. */
export interface CubeIntersections {
  cubeId: string;
  /** The cube's non-time dimensions, in the order of the position columns. */
  dimensionIds: readonly string[];
  /** Leaf positions, row-major, `dimensionIds.length` per intersection. */
  positions: Int32Array;
}

/** Decodes a compact intersection payload (§8.2) for a cube. */
export function decodeCubeIntersections(
  cubeId: string,
  dimensionIds: readonly string[],
  payload: CompactIntersections,
): CubeIntersections {
  if (payload.stride !== dimensionIds.length) {
    throw new RangeError(
      `cube "${cubeId}" has ${dimensionIds.length} dimensions but the payload stride is ${payload.stride}`,
    );
  }
  return { cubeId, dimensionIds, positions: decodeIntersections(payload) };
}

export interface IntersectionIndexInput {
  cubes: readonly CubeIntersections[];
  dimensions: ReadonlyMap<string, DimensionIndex>;
  /** Worksheet row dimensions in nesting order. */
  rowDimensionIds: readonly string[];
  /** dimensionId → member id. Slicer dimensions must not also be row dimensions. */
  slicers?: Readonly<Record<string, string>>;
}

/**
 * The member combinations that exist for a worksheet's row dimensions (D17).
 * Only combinations present in at least one cube's intersection set can be
 * reached.
 */
export interface IntersectionIndex {
  readonly rowDimensionIds: readonly string[];
  /** Number of distinct leaf combinations. */
  readonly count: number;
  /** Leaf positions per combination, row-major with stride = row dimension count, sorted lexicographically. */
  readonly tuples: Int32Array;
  /**
   * Leaf positions of row dimension `prefix.length` that co-occur with the
   * given members (one member index per leading row dimension, at any level).
   * Sorted ascending and distinct.
   */
  nextLeafPositions(prefix: readonly number[]): Int32Array;
  /** True when any existing combination lies under every given member. */
  hasPath(members: readonly number[]): boolean;
}

const MAX_SAFE_KEY = Number.MAX_SAFE_INTEGER;
const PREFIX_CACHE_LIMIT = 20_000;

function requireDimension(
  dimensions: ReadonlyMap<string, DimensionIndex>,
  id: string,
): DimensionIndex {
  const dimension = dimensions.get(id);
  if (!dimension) throw new RangeError(`unknown dimension "${id}"`);
  return dimension;
}

/**
 * Projects each cube's intersections onto the worksheet's row dimensions,
 * keeps those inside the slicer members, and unions the result across cubes.
 *
 * A cube contributes only when it dimensions every row dimension. A cube that
 * lacks a row dimension cannot say which combinations of that dimension exist,
 * so it adds none; its measures are shown as non-dimensioned on rows other
 * cubes produce (D15). A slicer on a dimension a cube does not have does not
 * restrict that cube.
 */
export function buildIntersectionIndex(input: IntersectionIndexInput): IntersectionIndex {
  const { cubes, dimensions, rowDimensionIds } = input;
  const slicers = input.slicers ?? {};
  const k = rowDimensionIds.length;
  if (k === 0) throw new RangeError('at least one row dimension is required');
  if (new Set(rowDimensionIds).size !== k) throw new RangeError('row dimensions must be distinct');

  const rowDims = rowDimensionIds.map((id) => requireDimension(dimensions, id));
  const slicerFilters = Object.entries(slicers).map(([dimensionId, memberId]) => {
    if (rowDimensionIds.includes(dimensionId)) {
      throw new RangeError(
        `dimension "${dimensionId}" cannot be both a row dimension and a slicer`,
      );
    }
    const dimension = requireDimension(dimensions, dimensionId);
    const member = dimension.idToIndex.get(memberId);
    if (member === undefined) {
      throw new RangeError(`slicer member "${memberId}" not found in dimension "${dimensionId}"`);
    }
    return {
      dimensionId,
      lo: dimension.leafLo[member] as number,
      hi: dimension.leafHi[member] as number,
    };
  });

  const leafCounts = rowDims.map((d) => d.leafCount);
  // Pack each combination into one number when the product fits, so that
  // sort + dedupe run on a native typed-array sort.
  let keySpace = 1;
  for (const c of leafCounts) keySpace *= Math.max(c, 1);
  const packable = keySpace <= MAX_SAFE_KEY;

  const projected: number[] = [];
  const keys: number[] = [];
  for (const cube of cubes) {
    const stride = cube.dimensionIds.length;
    if (stride === 0 || cube.positions.length % stride !== 0) {
      throw new RangeError(`cube "${cube.cubeId}" has malformed intersections`);
    }
    const columnOf = rowDimensionIds.map((id) => cube.dimensionIds.indexOf(id));
    if (columnOf.some((c) => c === -1)) continue;
    const filters = slicerFilters
      .map((f) => ({ ...f, column: cube.dimensionIds.indexOf(f.dimensionId) }))
      .filter((f) => f.column !== -1);
    const cubeDims = cube.dimensionIds.map((id) => requireDimension(dimensions, id));

    const rows = cube.positions.length / stride;
    outer: for (let r = 0; r < rows; r++) {
      const base = r * stride;
      for (let c = 0; c < stride; c++) {
        const position = cube.positions[base + c] as number;
        if (position < 0 || position >= (cubeDims[c] as DimensionIndex).leafCount) {
          throw new RangeError(
            `cube "${cube.cubeId}" intersection ${r} has leaf position ${position} out of range for "${cube.dimensionIds[c]}"`,
          );
        }
      }
      for (const f of filters) {
        const position = cube.positions[base + f.column] as number;
        if (position < f.lo || position >= f.hi) continue outer;
      }
      if (packable) {
        let key = 0;
        for (let d = 0; d < k; d++) {
          key =
            key * (leafCounts[d] as number) +
            (cube.positions[base + (columnOf[d] as number)] as number);
        }
        keys.push(key);
      } else {
        for (let d = 0; d < k; d++)
          projected.push(cube.positions[base + (columnOf[d] as number)] as number);
      }
    }
  }

  let tuples: Int32Array;
  if (packable) {
    const sorted = Float64Array.from(keys).sort();
    let unique = 0;
    for (let i = 0; i < sorted.length; i++) {
      if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[unique++] = sorted[i] as number;
    }
    tuples = new Int32Array(unique * k);
    for (let i = 0; i < unique; i++) {
      let key = sorted[i] as number;
      for (let d = k - 1; d >= 0; d--) {
        const size = leafCounts[d] as number;
        tuples[i * k + d] = key % size;
        key = Math.floor(key / size);
      }
    }
  } else {
    const count = projected.length / k;
    const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => {
      for (let d = 0; d < k; d++) {
        const diff = (projected[a * k + d] as number) - (projected[b * k + d] as number);
        if (diff !== 0) return diff;
      }
      return 0;
    });
    const out: number[] = [];
    let previous = -1;
    for (const index of order) {
      let same = previous !== -1;
      for (let d = 0; same && d < k; d++) {
        same = projected[index * k + d] === projected[previous * k + d];
      }
      if (!same) {
        for (let d = 0; d < k; d++) out.push(projected[index * k + d] as number);
        previous = index;
      }
    }
    tuples = Int32Array.from(out);
  }

  const count = tuples.length / k;
  const cache = new Map<string, Int32Array>();

  /** First tuple whose first column is >= `value`. */
  const lowerBound = (value: number): number => {
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((tuples[mid * k] as number) < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  /** Scans the tuples under `members`; collects the next column when `collect` is set. */
  const scan = (members: readonly number[], collect: boolean): number[] | boolean => {
    if (members.length > k) throw new RangeError('more members than row dimensions');
    const ranges = members.map((member, d) => {
      const dimension = rowDims[d] as DimensionIndex;
      if (member < 0 || member >= dimension.size) {
        throw new RangeError(`member index ${member} out of range for "${rowDimensionIds[d]}"`);
      }
      return { lo: dimension.leafLo[member] as number, hi: dimension.leafHi[member] as number };
    });
    const first = ranges[0];
    let start = 0;
    let end = count;
    if (first) {
      start = lowerBound(first.lo);
      end = lowerBound(first.hi);
    }
    const found: number[] = [];
    const nextColumn = members.length;
    for (let t = start; t < end; t++) {
      let match = true;
      for (let d = 1; match && d < ranges.length; d++) {
        const position = tuples[t * k + d] as number;
        const range = ranges[d] as { lo: number; hi: number };
        match = position >= range.lo && position < range.hi;
      }
      if (!match) continue;
      if (!collect) return true;
      found.push(tuples[t * k + nextColumn] as number);
    }
    return collect ? found : false;
  };

  return {
    rowDimensionIds,
    count,
    tuples,
    nextLeafPositions(prefix: readonly number[]): Int32Array {
      if (prefix.length >= k)
        throw new RangeError('prefix must be shorter than the row dimension count');
      const key = prefix.length === 1 ? String(prefix[0]) : prefix.join('/');
      const cached = cache.get(key);
      if (cached) return cached;
      const raw = Int32Array.from(scan(prefix, true) as number[]).sort();
      let unique = 0;
      for (let i = 0; i < raw.length; i++) {
        if (i === 0 || raw[i] !== raw[i - 1]) raw[unique++] = raw[i] as number;
      }
      const result = raw.slice(0, unique);
      if (cache.size >= PREFIX_CACHE_LIMIT) cache.clear();
      cache.set(key, result);
      return result;
    },
    hasPath(members: readonly number[]): boolean {
      if (members.length === 0) return count > 0;
      return scan(members, false) as boolean;
    },
  };
}
