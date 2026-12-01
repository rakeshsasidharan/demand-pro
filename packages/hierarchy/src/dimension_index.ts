import type { AttributeValue, CompactMembers } from '@demandpro/domain';

/**
 * Read-only index over one dimension's member tree (tech spec §9.1, §6.3).
 *
 * Members keep the positional numbering of the payload they were built from
 * ("member index"). Leaves are additionally numbered 0..leafCount-1 in
 * depth-first order, using sort order then name for siblings; the same
 * numbering is used on the server for intersection leaf positions, so both
 * sides agree on what a leaf position means.
 *
 * A member with no children is a leaf, whatever its level, so ragged
 * hierarchies (leaves at different depths) are supported.
 */
export interface DimensionIndex {
  readonly size: number;
  readonly ids: readonly string[];
  readonly codes: readonly string[];
  readonly names: readonly string[];
  /** Attribute columns from the payload, each as long as `ids`. */
  readonly attributes: Readonly<Record<string, readonly AttributeValue[]>>;
  /** Member index → id. */
  readonly idToIndex: ReadonlyMap<string, number>;
  /** Parent member index, or -1 for roots. */
  readonly parent: Int32Array;
  /** Distance from a root; roots are 0. */
  readonly depth: Int32Array;
  /** Depth of the deepest member, or -1 for an empty dimension. */
  readonly maxDepth: number;
  /** Level index from the payload. */
  readonly levelIndex: Int32Array;
  /** Root member indices, in sibling order. */
  readonly roots: Int32Array;
  /** Children of each member, in sibling order. */
  readonly children: readonly Int32Array[];
  /** 1 for members without children. */
  readonly isLeaf: Uint8Array;
  /** Member indices in depth-first order. */
  readonly dfsOrder: Int32Array;
  /** Member index → position in {@link dfsOrder}. */
  readonly dfsPosition: Int32Array;
  readonly leafCount: number;
  /** Leaf position → member index. */
  readonly leafMembers: Int32Array;
  /** First leaf position under each member (inclusive). */
  readonly leafLo: Int32Array;
  /** One past the last leaf position under each member. */
  readonly leafHi: Int32Array;
  /** Ancestors of a member from the root down, excluding the member itself. */
  ancestorsOf(index: number): number[];
  /** True when `ancestor` is `index` or one of its ancestors. */
  isSelfOrAncestor(ancestor: number, index: number): boolean;
}

function checkPayload(payload: CompactMembers): void {
  const count = payload.ids.length;
  const columns: [string, number][] = [
    ['codes', payload.codes.length],
    ['names', payload.names.length],
    ['parentIndex', payload.parentIndex.length],
    ['levelIndex', payload.levelIndex.length],
    ['sortOrder', payload.sortOrder.length],
  ];
  for (const [name, length] of columns) {
    if (length !== count) {
      throw new RangeError(`members.${name} has ${length} entries but ids has ${count}`);
    }
  }
}

/** Builds the index in O(n) (plus a sort of any sibling group that is not already ordered). */
export function buildDimensionIndex(payload: CompactMembers): DimensionIndex {
  checkPayload(payload);
  const n = payload.ids.length;
  const { parentIndex, sortOrder, names } = payload;

  const idToIndex = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const id = payload.ids[i] as string;
    if (idToIndex.has(id)) throw new RangeError(`duplicate member id "${id}"`);
    idToIndex.set(id, i);
  }

  // Children lists in compressed sparse form: counting sort by parent.
  const parent = new Int32Array(n);
  const childCount = new Int32Array(n + 1);
  let rootCount = 0;
  for (let i = 0; i < n; i++) {
    const p = parentIndex[i] as number;
    if (p < -1 || p >= n || p === i) {
      throw new RangeError(`member "${payload.ids[i]}" has invalid parent index ${p}`);
    }
    parent[i] = p;
    if (p === -1) rootCount++;
    else childCount[p] = (childCount[p] as number) + 1;
  }
  const offsets = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) offsets[i + 1] = (offsets[i] as number) + (childCount[i] as number);
  const fill = new Int32Array(n);
  const flat = new Int32Array(n - rootCount);
  const rootList = new Int32Array(rootCount);
  let rootFill = 0;
  for (let i = 0; i < n; i++) {
    const p = parent[i] as number;
    if (p === -1) rootList[rootFill++] = i;
    else {
      flat[(offsets[p] as number) + (fill[p] as number)] = i;
      fill[p] = (fill[p] as number) + 1;
    }
  }

  const compare = (a: number, b: number): number => {
    const bySort = (sortOrder[a] as number) - (sortOrder[b] as number);
    if (bySort !== 0) return bySort;
    const an = names[a] as string;
    const bn = names[b] as string;
    if (an !== bn) return an < bn ? -1 : 1;
    return a - b;
  };
  const sortRange = (array: Int32Array): Int32Array => {
    for (let i = 1; i < array.length; i++) {
      if (compare(array[i - 1] as number, array[i] as number) > 0) {
        return array.sort(compare);
      }
    }
    return array;
  };

  const roots = sortRange(rootList);
  const children: Int32Array[] = new Array<Int32Array>(n);
  for (let i = 0; i < n; i++) {
    children[i] = sortRange(
      flat.subarray(offsets[i] as number, offsets[i + 1] as number),
    ) as Int32Array;
  }

  // Iterative depth-first traversal: order, depth, leaf ranges.
  const depth = new Int32Array(n);
  const dfsOrder = new Int32Array(n);
  const dfsPosition = new Int32Array(n);
  const leafLo = new Int32Array(n);
  const leafHi = new Int32Array(n);
  const dfsEnd = new Int32Array(n);
  const isLeaf = new Uint8Array(n);
  const leafMembers = new Int32Array(n);
  let visited = 0;
  let leafCount = 0;

  const stackNode = new Int32Array(n);
  const stackNext = new Int32Array(n);
  for (const root of roots) {
    let top = 0;
    stackNode[0] = root;
    stackNext[0] = 0;
    depth[root] = 0;
    dfsPosition[root] = visited;
    dfsOrder[visited++] = root;
    leafLo[root] = leafCount;
    while (top >= 0) {
      const node = stackNode[top] as number;
      const kids = children[node] as Int32Array;
      const next = stackNext[top] as number;
      if (next === 0 && kids.length === 0) {
        isLeaf[node] = 1;
        leafMembers[leafCount] = node;
        leafCount++;
      }
      if (next < kids.length) {
        stackNext[top] = next + 1;
        const child = kids[next] as number;
        depth[child] = (depth[node] as number) + 1;
        dfsPosition[child] = visited;
        dfsOrder[visited++] = child;
        leafLo[child] = leafCount;
        top++;
        stackNode[top] = child;
        stackNext[top] = 0;
      } else {
        leafHi[node] = leafCount;
        dfsEnd[node] = visited;
        top--;
      }
    }
  }
  if (visited !== n) {
    throw new RangeError(
      `${n - visited} member(s) are not reachable from a root; the hierarchy contains a cycle`,
    );
  }

  let maxDepth = -1;
  for (let i = 0; i < n; i++) if ((depth[i] as number) > maxDepth) maxDepth = depth[i] as number;

  const ancestorsOf = (index: number): number[] => {
    const out: number[] = [];
    for (let p = parent[index] as number; p !== -1; p = parent[p] as number) out.push(p);
    return out.reverse();
  };

  return {
    size: n,
    ids: payload.ids,
    codes: payload.codes,
    names: payload.names,
    attributes: payload.attributes ?? {},
    idToIndex,
    parent,
    depth,
    maxDepth,
    levelIndex: Int32Array.from(payload.levelIndex),
    roots,
    children,
    isLeaf,
    dfsOrder,
    dfsPosition,
    leafCount,
    leafMembers: leafMembers.slice(0, leafCount),
    leafLo,
    leafHi,
    ancestorsOf,
    isSelfOrAncestor(ancestor: number, index: number): boolean {
      const position = dfsPosition[index] as number;
      return (
        position >= (dfsPosition[ancestor] as number) && position < (dfsEnd[ancestor] as number)
      );
    },
  };
}
