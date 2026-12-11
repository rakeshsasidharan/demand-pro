import type { DimensionIndex } from '@demandpro/hierarchy';

/**
 * The shape of one cube, shared by every scenario (tech spec §6.3): the dimension trees, the
 * time axis, and the intersections as leaf positions sorted by the cube's dimension order, so
 * the first dimension always selects a contiguous slice.
 */
export interface CubeStructure {
  readonly cubeId: string;
  /** The cube's non-time dimensions, in cube order. */
  readonly dimensionIds: readonly string[];
  readonly timeDimensionId: string;
  /** One index per cube dimension, parallel to `dimensionIds`. */
  readonly dimensions: readonly DimensionIndex[];
  /** The time dimension: its leaves are the weeks of the horizon, in order. */
  readonly time: DimensionIndex;
  readonly stride: number;
  readonly rowCount: number;
  readonly weekCount: number;
  /** Leaf positions, row-major (`stride` per row), sorted lexicographically. */
  readonly positions: Int32Array;
  /** The caller's id for each row (the database intersection id), in row order. */
  readonly rowIds: readonly string[];
  /** Row of an intersection id. */
  readonly rowOf: ReadonlyMap<string, number>;
}

export interface CubeStructureInput {
  readonly cubeId: string;
  readonly dimensionIds: readonly string[];
  readonly timeDimensionId: string;
  readonly dimensions: readonly DimensionIndex[];
  readonly time: DimensionIndex;
  /** Intersections in any order: an id and one leaf position per cube dimension. */
  readonly intersections: ReadonlyArray<{
    readonly id: string;
    readonly positions: readonly number[];
  }>;
}

/** Sorts the intersections and validates them against the dimension trees. */
export function buildCubeStructure(input: CubeStructureInput): CubeStructure {
  const stride = input.dimensionIds.length;
  if (stride === 0 || input.dimensions.length !== stride) {
    throw new RangeError('a cube needs one dimension index per cube dimension');
  }
  const order = input.intersections.map((_, index) => index);
  for (const [index, intersection] of input.intersections.entries()) {
    if (intersection.positions.length !== stride) {
      throw new RangeError(
        `intersection "${intersection.id}" has ${intersection.positions.length} positions, expected ${stride}`,
      );
    }
    for (const [dimension, position] of intersection.positions.entries()) {
      const leafCount = input.dimensions[dimension]?.leafCount ?? 0;
      if (!Number.isInteger(position) || position < 0 || position >= leafCount) {
        throw new RangeError(
          `intersection "${intersection.id}" (row ${index}) has leaf position ${position} outside dimension "${input.dimensionIds[dimension]}"`,
        );
      }
    }
  }
  order.sort((a, b) => {
    const left = input.intersections[a]?.positions ?? [];
    const right = input.intersections[b]?.positions ?? [];
    for (let d = 0; d < stride; d += 1) {
      const difference = (left[d] ?? 0) - (right[d] ?? 0);
      if (difference !== 0) {
        return difference;
      }
    }
    return 0;
  });
  const positions = new Int32Array(order.length * stride);
  const rowIds: string[] = [];
  const rowOf = new Map<string, number>();
  for (const [row, source] of order.entries()) {
    const intersection = input.intersections[source];
    if (intersection === undefined) {
      continue;
    }
    if (rowOf.has(intersection.id)) {
      throw new RangeError(`duplicate intersection id "${intersection.id}"`);
    }
    rowOf.set(intersection.id, row);
    rowIds.push(intersection.id);
    for (let d = 0; d < stride; d += 1) {
      positions[row * stride + d] = intersection.positions[d] ?? 0;
    }
  }
  for (let row = 1; row < order.length; row += 1) {
    let same = true;
    for (let d = 0; d < stride && same; d += 1) {
      same = positions[row * stride + d] === positions[(row - 1) * stride + d];
    }
    if (same) {
      throw new RangeError(
        `intersections "${rowIds[row - 1]}" and "${rowIds[row]}" are the same combination`,
      );
    }
  }
  return {
    cubeId: input.cubeId,
    dimensionIds: input.dimensionIds,
    timeDimensionId: input.timeDimensionId,
    dimensions: input.dimensions,
    time: input.time,
    stride,
    rowCount: order.length,
    weekCount: input.time.leafCount,
    positions,
    rowIds,
    rowOf,
  };
}
