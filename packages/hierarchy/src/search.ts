import type { DimensionIndex } from './dimension_index';
import type { NodePath, PathNode } from './expansion';
import type { IntersectionIndex } from './intersection_index';
import { filterKeepSet, isFilterActive, type MemberFilter } from './member_filter';

export interface SearchInput {
  dimensions: ReadonlyMap<string, DimensionIndex>;
  rowDimensionIds: readonly string[];
  intersections: IntersectionIndex;
  /** Case-insensitive substring of a member's name or code. */
  text: string;
  /** Maximum matches returned (default 1000). */
  limit?: number;
  /**
   * The worksheet's row filters. Only combinations the filters keep are searched, so every match
   * is a row the filtered view can show.
   */
  filters?: Readonly<Record<string, MemberFilter>>;
}

export interface SearchResult {
  /**
   * Every path at which a matching member appears, grouped by row dimension
   * (outermost first). Outer nodes of a path are the leaf members of the
   * existing combination, so a path can be passed straight to `reveal`.
   */
  matches: NodePath[];
  /** True when more matches exist than `limit`. */
  truncated: boolean;
}

const DEFAULT_LIMIT = 1000;

/**
 * Substring search over the members of the row dimensions (§9.5). A member
 * matches once for each existing combination of outer members it appears
 * under, so "3 matches" counts rows the user can navigate to.
 */
export function searchMembers(input: SearchInput): SearchResult {
  const { dimensions, rowDimensionIds, intersections } = input;
  const limit = input.limit ?? DEFAULT_LIMIT;
  const text = input.text.trim().toLowerCase();
  if (text === '') return { matches: [], truncated: false };

  const dims = rowDimensionIds.map((id) => {
    const dimension = dimensions.get(id);
    if (!dimension) throw new RangeError(`unknown dimension "${id}"`);
    return dimension;
  });
  const k = dims.length;
  const matching = dims.map((dim) => {
    const flags = new Uint8Array(dim.size);
    for (let i = 0; i < dim.size; i++) {
      if (
        (dim.names[i] as string).toLowerCase().includes(text) ||
        (dim.codes[i] as string).toLowerCase().includes(text)
      ) {
        flags[i] = 1;
      }
    }
    return flags;
  });

  // A combination is visible when the filters keep every one of its leaves (a kept leaf keeps
  // its ancestors).
  const keeps = rowDimensionIds.map((id, d) => {
    const filter = input.filters?.[id];
    return isFilterActive(filter) ? filterKeepSet(dims[d] as DimensionIndex, filter) : undefined;
  });
  const filtered = keeps.some((keep) => keep !== undefined);

  const perDimension: NodePath[][] = dims.map(() => []);
  const seen = dims.map(() => new Set<string>());
  let total = 0;
  let truncated = false;
  const { tuples, count } = intersections;

  const nodeOf = (d: number, member: number): PathNode => ({
    dimensionId: rowDimensionIds[d] as string,
    memberId: (dims[d] as DimensionIndex).ids[member] as string,
    depth: (dims[d] as DimensionIndex).depth[member] as number,
  });

  scan: for (let t = 0; t < count; t++) {
    if (filtered) {
      let visible = true;
      for (let d = 0; d < k && visible; d++) {
        const keep = keeps[d];
        const dim = dims[d] as DimensionIndex;
        visible =
          keep === undefined || keep[dim.leafMembers[tuples[t * k + d] as number] as number] === 1;
      }
      if (!visible) continue;
    }
    for (let d = 0; d < k; d++) {
      const dim = dims[d] as DimensionIndex;
      const flags = matching[d] as Uint8Array;
      let member: number = dim.leafMembers[tuples[t * k + d] as number] as number;
      while (member !== -1) {
        if (flags[member]) {
          let key = `${member}`;
          for (let o = 0; o < d; o++) key = `${tuples[t * k + o]}/${key}`;
          const bucket = seen[d] as Set<string>;
          if (!bucket.has(key)) {
            if (total >= limit) {
              truncated = true;
              break scan;
            }
            bucket.add(key);
            total++;
            const path: PathNode[] = [];
            for (let o = 0; o < d; o++) {
              const outer = dims[o] as DimensionIndex;
              path.push(nodeOf(o, outer.leafMembers[tuples[t * k + o] as number] as number));
            }
            path.push(nodeOf(d, member));
            (perDimension[d] as NodePath[]).push(path);
          }
        }
        member = dim.parent[member] as number;
      }
    }
  }
  return { matches: perDimension.flat(), truncated };
}
