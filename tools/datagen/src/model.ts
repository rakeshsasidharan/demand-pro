import type { DimensionSpec } from './config';
import { Rng, streamFor } from './prng';

export interface GeneratedMember {
  readonly code: string;
  readonly name: string;
  /** Empty for a child of the system root "All". */
  readonly parentCode: string;
  readonly depth: number;
  readonly sortOrder: number;
  readonly isLeaf: boolean;
  readonly attributes: Readonly<Record<string, string | number | boolean>> | undefined;
}

export interface GeneratedDimension {
  readonly spec: DimensionSpec;
  /** Pre-order: every parent comes before its children. */
  readonly members: readonly GeneratedMember[];
  readonly leaves: readonly GeneratedMember[];
  /** Number of members at each depth. */
  readonly counts: readonly number[];
}

function digits(value: number): number {
  return String(Math.max(1, Math.ceil(value))).length;
}

/** Whole children per parent: the fan-out, strayed by up to `variance` of itself. */
function childCount(fanOut: number, variance: number, rng: Rng): number {
  if (variance === 0) {
    return fanOut;
  }
  return Math.max(1, Math.round(fanOut * (1 + variance * (rng.next() * 2 - 1))));
}

/**
 * Builds one dimension's member tree. Codes are `<PREFIX>-<n>` with `n` counting up through
 * the level in tree order and zero-padded to the width of the largest possible count, so
 * codes sort in tree order and never collide.
 */
export function buildDimension(spec: DimensionSpec, seed: number): GeneratedDimension {
  const rng = streamFor(seed, 'dimension', spec.code);
  const members: GeneratedMember[] = [];
  const counts = spec.levels.map(() => 0);

  const widths: number[] = [];
  let ceiling = 1;
  for (const level of spec.levels) {
    ceiling *= level.fanOut * (1 + spec.variance);
    widths.push(Math.max(2, digits(ceiling)));
  }

  const build = (depth: number, parentCode: string): void => {
    const level = spec.levels[depth];
    if (level === undefined) {
      return;
    }
    const total = childCount(level.fanOut, spec.variance, rng);
    const isLeafLevel = depth === spec.levels.length - 1;
    for (let sibling = 1; sibling <= total; sibling += 1) {
      counts[depth] = (counts[depth] ?? 0) + 1;
      const serial = String(counts[depth]).padStart(widths[depth] ?? 2, '0');
      const code = `${level.prefix}-${serial}`;
      const attributes =
        isLeafLevel && spec.attributes
          ? {
              segment: `S${rng.int(1, 4)}`,
              rank: rng.int(1, 1000),
              active: rng.next() < 0.9,
            }
          : undefined;
      members.push({
        code,
        name: `${level.name} ${serial}`,
        parentCode,
        depth,
        sortOrder: sibling,
        isLeaf: isLeafLevel,
        attributes,
      });
      build(depth + 1, code);
    }
  };
  build(0, '');

  return {
    spec,
    members,
    leaves: members.filter((member) => member.isLeaf),
    counts,
  };
}

/**
 * Picks `count` distinct combinations out of `total`, as ascending indexes into the mixed-radix
 * space of the cube's dimensions (the first dimension is the most significant digit).
 */
export function sampleCombinations(total: number, count: number, rng: Rng): number[] {
  if (count > total) {
    throw new Error(`cannot pick ${count} intersections out of ${total} possible combinations`);
  }
  if (count === total) {
    return Array.from({ length: total }, (_, index) => index);
  }
  // Rejection sampling works while fewer than half the combinations are wanted; otherwise
  // pick the ones to leave out.
  const invert = count * 2 > total;
  const wanted = invert ? total - count : count;
  const chosen = new Set<number>();
  while (chosen.size < wanted) {
    chosen.add(Math.floor(rng.next() * total));
  }
  if (!invert) {
    const sorted = Float64Array.from(chosen);
    sorted.sort();
    return Array.from(sorted);
  }
  const result: number[] = [];
  for (let index = 0; index < total; index += 1) {
    if (!chosen.has(index)) {
      result.push(index);
    }
  }
  return result;
}

/** Splits a combination index into one leaf index per dimension. */
export function decodeCombination(index: number, sizes: readonly number[]): number[] {
  const parts = new Array<number>(sizes.length).fill(0);
  let rest = index;
  for (let position = sizes.length - 1; position >= 0; position -= 1) {
    const size = sizes[position] ?? 1;
    parts[position] = rest % size;
    rest = Math.floor(rest / size);
  }
  return parts;
}
