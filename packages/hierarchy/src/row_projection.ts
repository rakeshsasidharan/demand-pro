import type { AttributeValue } from '@demandpro/domain';
import type { DimensionIndex } from './dimension_index';
import {
  escapeKeyPart,
  nodeKeySegment,
  type AxisExpansion,
  type NodePath,
  type PathNode,
} from './expansion';
import type { IntersectionIndex } from './intersection_index';

/** A measure as the projection needs it. */
export interface ProjectionMeasure {
  id: string;
  displayOrder: number;
  /** The cube's non-time dimensions the measure is defined over. */
  dimensionIds: readonly string[];
}

/** Keeps members that match, plus their ancestors. All given conditions must hold. */
export interface MemberFilter {
  /** Case-insensitive substring of the member's name or code. */
  text?: string;
  /** Attribute equality; every listed attribute must match. */
  attributes?: Readonly<Record<string, AttributeValue>>;
}

export interface MemberSort {
  by: 'name' | 'code' | { attribute: string };
  direction?: 'asc' | 'desc';
}

export interface RowProjectionInput {
  dimensions: ReadonlyMap<string, DimensionIndex>;
  /** Worksheet row dimensions, outermost first (D10). */
  rowDimensionIds: readonly string[];
  intersections: IntersectionIndex;
  expansion: AxisExpansion;
  /** Measures to show; emitted in `displayOrder`. */
  measures: readonly ProjectionMeasure[];
  /** D15: skip measures that ignore a row dimension instead of flagging them. */
  hideNonDimensionedMeasures?: boolean;
  /** Per-dimension filters; aggregates are unaffected (D6). */
  filters?: Readonly<Record<string, MemberFilter>>;
  /** Per-dimension sibling order; defaults to the dimension's own order. */
  sort?: Readonly<Record<string, MemberSort>>;
  /** Level names per dimension, indexed by level index. */
  levelNames?: Readonly<Record<string, readonly string[]>>;
}

export interface MemberRow {
  kind: 'member';
  key: string;
  dimensionId: string;
  memberId: string;
  path: NodePath;
  /** Depth within the member's own dimension. */
  depth: number;
  levelName: string;
  hasChildren: boolean;
  expanded: boolean;
}

export interface MeasureRow {
  kind: 'measure';
  key: string;
  /** Path of the terminal member this measure belongs to. */
  path: NodePath;
  measureId: string;
  /** Row dimensions the measure ignores (D15); absent when it uses them all. */
  nonDimensioned?: readonly string[];
}

export type ProjectedRow = MemberRow | MeasureRow;

const EMPTY_LEAVES: Int32Array = new Int32Array(0);

function hasLeafIn(sorted: Int32Array, lo: number, hi: number): boolean {
  let a = 0;
  let b = sorted.length;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if ((sorted[mid] as number) < lo) a = mid + 1;
    else b = mid;
  }
  return a < sorted.length && (sorted[a] as number) < hi;
}

/**
 * Calls `visitChild` for each of `siblings` that has an allowed leaf below it.
 * With the dimension's own order, siblings are contiguous ascending leaf
 * ranges, so non-qualifying siblings are skipped by binary search instead of
 * being tested one by one; a custom order falls back to a linear scan.
 */
function eachAllowedSibling(
  index: DimensionIndex,
  siblings: Int32Array,
  allowed: Int32Array,
  ascending: boolean,
  lo: number,
  hi: number,
  visitChild: (child: number) => void,
): void {
  if (!ascending) {
    for (const child of siblings) visitChild(child);
    return;
  }
  // Start at the first allowed leaf inside [lo, hi).
  let next = 0;
  for (let a = 0, b = allowed.length; a < b;) {
    const mid = (a + b) >>> 1;
    if ((allowed[mid] as number) < lo) a = mid + 1;
    else b = mid;
    next = a;
  }
  while (next < allowed.length && (allowed[next] as number) < hi) {
    const leaf = allowed[next] as number;
    let left = 0;
    let right = siblings.length - 1;
    let found = -1;
    while (left <= right) {
      const mid = (left + right) >>> 1;
      const child = siblings[mid] as number;
      if ((index.leafHi[child] as number) <= leaf) left = mid + 1;
      else if ((index.leafLo[child] as number) > leaf) right = mid - 1;
      else {
        found = child;
        break;
      }
    }
    if (found === -1) {
      // `leaf` lies under no sibling; advance to the first allowed leaf past it.
      next++;
      continue;
    }
    visitChild(found);
    const end = index.leafHi[found] as number;
    while (next < allowed.length && (allowed[next] as number) < end) next++;
  }
}

function matchesFilter(index: DimensionIndex, member: number, filter: MemberFilter): boolean {
  const text = filter.text?.trim().toLowerCase();
  if (text) {
    const name = (index.names[member] as string).toLowerCase();
    const code = (index.codes[member] as string).toLowerCase();
    if (!name.includes(text) && !code.includes(text)) return false;
  }
  for (const [attribute, wanted] of Object.entries(filter.attributes ?? {})) {
    if (index.attributes[attribute]?.[member] !== wanted) return false;
  }
  return true;
}

function isActive(filter: MemberFilter | undefined): filter is MemberFilter {
  return (
    filter !== undefined &&
    ((filter.text?.trim() ?? '') !== '' || Object.keys(filter.attributes ?? {}).length > 0)
  );
}

/**
 * keep[i] = 1 when member i matches, a descendant matches (so ancestors of
 * matches stay), or an ancestor matches (a matched member keeps its subtree).
 * Runs in O(n).
 */
function keepSet(index: DimensionIndex, filter: MemberFilter): Uint8Array {
  const keep = new Uint8Array(index.size);
  const inSubtree = new Uint8Array(index.size);
  for (let position = 0; position < index.size; position++) {
    const member = index.dfsOrder[position] as number;
    const parent = index.parent[member] as number;
    if (matchesFilter(index, member, filter) || (parent !== -1 && inSubtree[parent] === 1)) {
      inSubtree[member] = 1;
    }
  }
  for (let position = index.size - 1; position >= 0; position--) {
    const member = index.dfsOrder[position] as number;
    if (inSubtree[member] === 1 || keep[member] === 1) {
      keep[member] = 1;
      const parent = index.parent[member] as number;
      if (parent !== -1) keep[parent] = 1;
    }
  }
  return keep;
}

function sortedSiblings(index: DimensionIndex, siblings: Int32Array, sort: MemberSort): Int32Array {
  const read = (member: number): string | number | boolean | null | undefined => {
    if (sort.by === 'name') return index.names[member];
    if (sort.by === 'code') return index.codes[member];
    return index.attributes[sort.by.attribute]?.[member];
  };
  const direction = sort.direction === 'desc' ? -1 : 1;
  const position = new Map<number, number>();
  siblings.forEach((member, i) => position.set(member, i));
  return Int32Array.from(siblings).sort((a, b) => {
    const va = read(a);
    const vb = read(b);
    const aMissing = va === null || va === undefined;
    const bMissing = vb === null || vb === undefined;
    if (aMissing !== bMissing) return aMissing ? 1 : -1; // missing values last in either direction
    if (!aMissing && !bMissing && va !== vb) {
      const result =
        typeof va === 'number' && typeof vb === 'number'
          ? va - vb
          : String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' });
      if (result !== 0) return result * direction;
    }
    return (position.get(a) as number) - (position.get(b) as number);
  });
}

/**
 * Projects a worksheet's visible rows (tech spec §9.3).
 *
 * A depth-first walk of the first row dimension emits member rows. A node is
 * *terminal* when it is collapsed or a leaf; below a terminal node the next
 * row dimension's tree is nested, restricted to members that co-occur with
 * the path so far in the intersection index (D17). Terminal nodes of the
 * last dimension emit one measure row per measure; expanded nodes emit
 * children and no measure rows. Filtering keeps matches (with their subtrees) and their ancestors; sorting
 * reorders siblings only. Nodes with no existing combinations below them
 * produce no rows.
 */
export function projectRows(input: RowProjectionInput): ProjectedRow[] {
  const { dimensions, rowDimensionIds, intersections, expansion } = input;
  const k = rowDimensionIds.length;
  if (k === 0) throw new RangeError('at least one row dimension is required');
  const dims = rowDimensionIds.map((id) => {
    const dimension = dimensions.get(id);
    if (!dimension) throw new RangeError(`unknown dimension "${id}"`);
    return dimension;
  });

  const keeps = rowDimensionIds.map((id, d) => {
    const filter = input.filters?.[id];
    return isActive(filter) ? keepSet(dims[d] as DimensionIndex, filter) : undefined;
  });
  const sorts = rowDimensionIds.map((id) => input.sort?.[id]);
  const orderCache = rowDimensionIds.map(() => new Map<number, Int32Array>());
  const rootsOrder = rowDimensionIds.map((_, d) => {
    const dim = dims[d] as DimensionIndex;
    const sort = sorts[d];
    return sort ? sortedSiblings(dim, dim.roots, sort) : dim.roots;
  });
  const childrenOf = (d: number, node: number): Int32Array => {
    const dim = dims[d] as DimensionIndex;
    const sort = sorts[d];
    const base = dim.children[node] as Int32Array;
    if (!sort || base.length < 2) return base;
    const cache = orderCache[d] as Map<number, Int32Array>;
    let ordered = cache.get(node);
    if (!ordered) {
      ordered = sortedSiblings(dim, base, sort);
      cache.set(node, ordered);
    }
    return ordered;
  };
  const segments = rowDimensionIds.map(() => new Map<number, string>());
  const segmentOf = (d: number, node: number): string => {
    const cache = segments[d] as Map<number, string>;
    let segment = cache.get(node);
    if (segment === undefined) {
      segment = nodeKeySegment(
        rowDimensionIds[d] as string,
        (dims[d] as DimensionIndex).ids[node] as string,
      );
      cache.set(node, segment);
    }
    return segment;
  };

  const measureTemplates = [...input.measures]
    .sort((a, b) => a.displayOrder - b.displayOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((measure) => {
      const ignored = rowDimensionIds.filter((id) => !measure.dimensionIds.includes(id));
      return {
        id: measure.id,
        keyPart: `#${escapeKeyPart(measure.id)}`,
        ignored: ignored.length > 0 ? ignored : undefined,
      };
    })
    .filter((m) => !(input.hideNonDimensionedMeasures && m.ignored));

  const rows: ProjectedRow[] = [];

  /** Returns true when the node produced rows. */
  const visit = (
    d: number,
    node: number,
    outer: readonly PathNode[],
    outerKey: string,
    outerMembers: readonly number[],
    allowed: Int32Array,
  ): boolean => {
    const dim = dims[d] as DimensionIndex;
    if (!hasLeafIn(allowed, dim.leafLo[node] as number, dim.leafHi[node] as number)) return false;
    if (keeps[d] && !(keeps[d] as Uint8Array)[node]) return false;

    const dimensionId = rowDimensionIds[d] as string;
    const memberId = dim.ids[node] as string;
    const depth = dim.depth[node] as number;
    const pathNode: PathNode = { dimensionId, memberId, depth };
    const path: NodePath = [...outer, pathNode];
    const key = outerKey === '' ? segmentOf(d, node) : `${outerKey}/${segmentOf(d, node)}`;
    const hasChildren = (dim.children[node] as Int32Array).length > 0;
    const expanded =
      hasChildren &&
      (expansion.overrides.get(key) !== undefined
        ? expansion.overrides.get(key) === 'expanded'
        : depth < (expansion.globalDepth[dimensionId] ?? 0));

    const start = rows.length;
    rows.push({
      kind: 'member',
      key,
      dimensionId,
      memberId,
      path,
      depth,
      levelName: input.levelNames?.[dimensionId]?.[dim.levelIndex[node] as number] ?? '',
      hasChildren,
      expanded,
    });

    let produced = false;
    if (expanded) {
      eachAllowedSibling(
        dim,
        childrenOf(d, node),
        allowed,
        !sorts[d],
        dim.leafLo[node] as number,
        dim.leafHi[node] as number,
        (child) => {
          produced = visit(d, child, outer, outerKey, outerMembers, allowed) || produced;
        },
      );
    } else if (d < k - 1) {
      const members = [...outerMembers, node];
      const nested = intersections.nextLeafPositions(members);
      if (nested.length > 0) {
        eachAllowedSibling(
          dims[d + 1] as DimensionIndex,
          rootsOrder[d + 1] as Int32Array,
          nested,
          !sorts[d + 1],
          0,
          (dims[d + 1] as DimensionIndex).leafCount,
          (root) => {
            produced = visit(d + 1, root, path, key, members, nested) || produced;
          },
        );
      }
    } else {
      for (const measure of measureTemplates) {
        const row: MeasureRow = {
          kind: 'measure',
          key: key + measure.keyPart,
          path,
          measureId: measure.id,
        };
        if (measure.ignored) row.nonDimensioned = measure.ignored;
        rows.push(row);
      }
      produced = true;
    }
    if (!produced) {
      rows.length = start;
      return false;
    }
    return true;
  };

  const top = intersections.count > 0 ? intersections.nextLeafPositions([]) : EMPTY_LEAVES;
  if (top.length > 0) {
    eachAllowedSibling(
      dims[0] as DimensionIndex,
      rootsOrder[0] as Int32Array,
      top,
      !sorts[0],
      0,
      (dims[0] as DimensionIndex).leafCount,
      (root) => {
        visit(0, root, [], '', [], top);
      },
    );
  }
  return rows;
}

/**
 * Returns a projector that reuses its last result while every input object is
 * identical (by reference), so UI re-renders that change nothing are free.
 */
export function createRowProjector(): (input: RowProjectionInput) => ProjectedRow[] {
  let last: { input: RowProjectionInput; rows: ProjectedRow[] } | undefined;
  const KEYS: (keyof RowProjectionInput)[] = [
    'dimensions',
    'rowDimensionIds',
    'intersections',
    'expansion',
    'measures',
    'hideNonDimensionedMeasures',
    'filters',
    'sort',
    'levelNames',
  ];
  return (input) => {
    const previous = last?.input;
    if (last && previous && KEYS.every((key) => previous[key] === input[key])) return last.rows;
    const rows = projectRows(input);
    last = { input, rows };
    return rows;
  };
}
