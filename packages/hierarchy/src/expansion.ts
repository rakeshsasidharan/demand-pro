import { z } from 'zod';
import type { DimensionIndex } from './dimension_index';

/** Dimension id used when the same structure drives the time axis (§9.2). */
export const TIME_AXIS_ID = 'time';

export type OverrideState = 'expanded' | 'collapsed';

/**
 * Expansion state of one or more axes (tech spec §9.2, D4).
 *
 * `globalDepth` is the default depth per dimension: a node is expanded when
 * its depth is below it. `overrides` are keyed by *path* (outer tuple prefix
 * plus node), so expanding a member under one parent never expands it under
 * another. Instances are immutable: every operation returns a new state.
 */
export interface AxisExpansion {
  readonly globalDepth: Readonly<Record<string, number>>;
  readonly overrides: ReadonlyMap<string, OverrideState>;
}

/** One step of a path: a member of a dimension and its depth in that dimension. */
export interface PathNode {
  readonly dimensionId: string;
  readonly memberId: string;
  readonly depth: number;
}

/**
 * Outer row-dimension nodes first, then the node itself. A single-dimension
 * axis (time) uses one-element paths.
 */
export type NodePath = readonly PathNode[];

const SPECIAL_CHARS = /[%/:#]/;

const escapeSegment = (value: string): string =>
  !SPECIAL_CHARS.test(value)
    ? value
    : value.replace(/%/g, '%25').replace(/\//g, '%2F').replace(/:/g, '%3A').replace(/#/g, '%23');

const unescapeSegment = (value: string): string =>
  value.replace(/%23/g, '#').replace(/%3A/g, ':').replace(/%2F/g, '/').replace(/%25/g, '%');

/** One `dimension:member` step of a path key, escaped. */
export function nodeKeySegment(dimensionId: string, memberId: string): string {
  return `${escapeSegment(dimensionId)}:${escapeSegment(memberId)}`;
}

/** Escapes an id for use after the `#` of a measure-row key. */
export const escapeKeyPart = escapeSegment;

/** Stable key such as `prod:123/loc:45`; ids are escaped so any id is safe. */
export function pathKey(path: NodePath): string {
  return path.map((node) => nodeKeySegment(node.dimensionId, node.memberId)).join('/');
}

/** Dimension id of the node a key ends in. */
function keyDimension(key: string): string {
  const lastSegment = key.slice(key.lastIndexOf('/') + 1);
  return unescapeSegment(lastSegment.slice(0, lastSegment.indexOf(':')));
}

function lastNode(path: NodePath): PathNode {
  const node = path[path.length - 1];
  if (!node) throw new RangeError('a path needs at least one node');
  return node;
}

function freeze(
  globalDepth: Record<string, number>,
  overrides: Map<string, OverrideState>,
): AxisExpansion {
  return Object.freeze({ globalDepth: Object.freeze(globalDepth), overrides });
}

/** Creates a state with the given default depths and no overrides. */
export function createExpansion(globalDepth: Readonly<Record<string, number>> = {}): AxisExpansion {
  for (const [dimensionId, depth] of Object.entries(globalDepth)) assertDepth(dimensionId, depth);
  return freeze({ ...globalDepth }, new Map());
}

function assertDepth(dimensionId: string, depth: number): void {
  if (!Number.isInteger(depth) || depth < 0) {
    throw new RangeError(`depth for "${dimensionId}" must be a non-negative integer, got ${depth}`);
  }
}

/** Default (override-free) expanded state of a node. */
function defaultExpanded(state: AxisExpansion, node: PathNode): boolean {
  return node.depth < (state.globalDepth[node.dimensionId] ?? 0);
}

/** An override wins; otherwise the node is expanded when above the global depth. */
export function isExpanded(state: AxisExpansion, path: NodePath): boolean {
  const override = state.overrides.get(pathKey(path));
  if (override !== undefined) return override === 'expanded';
  return defaultExpanded(state, lastNode(path));
}

/** Sets the default depth of a dimension and clears that dimension's overrides only (D4). */
export function setGlobalDepth(
  state: AxisExpansion,
  dimensionId: string,
  depth: number,
): AxisExpansion {
  assertDepth(dimensionId, depth);
  const overrides = new Map<string, OverrideState>();
  for (const [key, value] of state.overrides) {
    if (keyDimension(key) !== dimensionId) overrides.set(key, value);
  }
  return freeze({ ...state.globalDepth, [dimensionId]: depth }, overrides);
}

/**
 * Expands every level of the given dimensions (all known ones when omitted),
 * clearing their overrides. `indexes` supply each dimension's depth.
 */
export function expandAll(
  state: AxisExpansion,
  indexes: ReadonlyMap<string, DimensionIndex>,
  dimensionIds: readonly string[] = [...indexes.keys()],
): AxisExpansion {
  let next = state;
  for (const dimensionId of dimensionIds) {
    const index = indexes.get(dimensionId);
    if (!index) throw new RangeError(`unknown dimension "${dimensionId}"`);
    next = setGlobalDepth(next, dimensionId, index.maxDepth + 1);
  }
  return next;
}

/**
 * Collapses the given dimensions (all dimensions with a depth or override
 * when omitted) down to their roots, clearing their overrides.
 */
export function collapseAll(state: AxisExpansion, dimensionIds?: readonly string[]): AxisExpansion {
  const targets = dimensionIds ?? [
    ...new Set([
      ...Object.keys(state.globalDepth),
      ...[...state.overrides.keys()].map(keyDimension),
    ]),
  ];
  let next = state;
  for (const dimensionId of targets) next = setGlobalDepth(next, dimensionId, 0);
  return next;
}

/** Returns a state where `path` has the wanted expansion; the same object when nothing changes. */
function withExpanded(state: AxisExpansion, path: NodePath, expanded: boolean): AxisExpansion {
  if (isExpanded(state, path) === expanded) return state;
  const key = pathKey(path);
  const overrides = new Map(state.overrides);
  if (expanded === defaultExpanded(state, lastNode(path))) overrides.delete(key);
  else overrides.set(key, expanded ? 'expanded' : 'collapsed');
  return freeze({ ...state.globalDepth }, overrides);
}

/**
 * Flips a node. Stores an override, or removes it when the new state equals
 * the default, so an untouched axis stays free of overrides.
 */
export function toggle(state: AxisExpansion, path: NodePath): AxisExpansion {
  return withExpanded(state, path, !isExpanded(state, path));
}

/**
 * Makes `path` visible: expands every ancestor of each node within its
 * dimension. Outer nodes of a nested path must be terminal for the inner
 * dimension's tree to appear under them (§9.3), so non-leaf outer nodes are
 * collapsed. The final node itself keeps its state.
 */
export function reveal(
  state: AxisExpansion,
  path: NodePath,
  indexes: ReadonlyMap<string, DimensionIndex>,
): AxisExpansion {
  let next = state;
  path.forEach((node, position) => {
    const index = indexes.get(node.dimensionId);
    const member = index?.idToIndex.get(node.memberId);
    if (!index || member === undefined) {
      throw new RangeError(
        `member "${node.memberId}" not found in dimension "${node.dimensionId}"`,
      );
    }
    const outer = path.slice(0, position);
    for (const ancestor of index.ancestorsOf(member)) {
      const ancestorPath: NodePath = [
        ...outer,
        {
          dimensionId: node.dimensionId,
          memberId: index.ids[ancestor] as string,
          depth: index.depth[ancestor] as number,
        },
      ];
      next = withExpanded(next, ancestorPath, true);
    }
    if (position < path.length - 1 && !index.isLeaf[member]) {
      next = withExpanded(next, path.slice(0, position + 1), false);
    }
  });
  return next;
}

const SerializedExpansionSchema = z.strictObject({
  version: z.literal(1),
  globalDepth: z.record(z.string(), z.number().int().nonnegative()),
  overrides: z.array(z.tuple([z.string(), z.enum(['expanded', 'collapsed'])])),
});

export type SerializedExpansion = z.infer<typeof SerializedExpansionSchema>;

/** JSON-safe form for browser persistence; overrides are sorted so output is deterministic. */
export function serializeExpansion(state: AxisExpansion): SerializedExpansion {
  return {
    version: 1,
    globalDepth: { ...state.globalDepth },
    overrides: [...state.overrides].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/**
 * Restores a state saved by {@link serializeExpansion}. Returns `undefined`
 * for anything that is not a valid saved state (corrupt or from an unknown
 * version), so callers fall back to their defaults.
 */
export function deserializeExpansion(raw: unknown): AxisExpansion | undefined {
  const parsed = SerializedExpansionSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  return freeze({ ...parsed.data.globalDepth }, new Map(parsed.data.overrides));
}
