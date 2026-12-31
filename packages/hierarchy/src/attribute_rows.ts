import type { PathStep, RowPath } from '@demandpro/domain';
import { escapeKeyPart, nodeKeySegment } from './expansion';

/**
 * Row tuples, expansion and row projection for attribute dimensions (tech spec D4, D28,
 * §9.1 to §9.3, §9.5). A worksheet groups its rows by up to 10 row attributes taken from any of
 * its dimensions, in any order. Everything here is a pure function over typed arrays.
 */

// --- Indexes (§9.1) -------------------------------------------------------------------------

export interface AttributeIndex {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly valueIds: readonly string[];
  readonly valueIdToIndex: ReadonlyMap<string, number>;
  readonly codes: readonly string[];
  readonly descriptions: readonly string[];
  readonly sortOrders: readonly number[];
  /** For each main item position, the position of its value in this attribute's list. */
  readonly valueIndex: Int32Array;
}

/** A standard dimension: main items by position, and per attribute the value list and column. */
export interface AttributeDimensionIndex {
  readonly id: string;
  readonly mainItem: { readonly attributeId: string; readonly name: string };
  readonly itemCount: number;
  readonly itemIds: readonly string[];
  readonly idToIndex: ReadonlyMap<string, number>;
  readonly itemCodes: readonly string[];
  readonly itemNames: readonly string[];
  readonly itemSortOrders: readonly number[];
  readonly attributes: readonly AttributeIndex[];
  readonly attributeById: ReadonlyMap<string, AttributeIndex>;
}

/**
 * The compact main items payload of tech spec §8.2 (`GET /dimensions/:id/members`): parallel
 * arrays, and per attribute a base64 `Int32Array` of value positions with its value list.
 */
export interface AttributeMembersInput {
  readonly dimensionId: string;
  readonly mainItem: { readonly attributeId: string; readonly name: string };
  readonly ids: readonly string[];
  readonly codes: readonly string[];
  readonly names: readonly string[];
  readonly sortOrder: readonly number[];
  readonly attributes: readonly {
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly valueIndex: string;
    readonly values: {
      readonly ids: readonly string[];
      readonly codes: readonly string[];
      readonly descriptions: readonly string[];
      readonly sortOrder: readonly number[];
    };
  }[];
}

// Present in browsers and in Node; this package's TypeScript config has no DOM library.
declare const atob: (data: string) => string;

/** Decodes a base64 little-endian `Int32Array` (works in the browser and in Node). */
export function decodeIndexColumn(text: string): Int32Array {
  const binary = atob(text);
  const view = new DataView(new ArrayBuffer(binary.length));
  for (let at = 0; at < binary.length; at += 1) {
    view.setUint8(at, binary.charCodeAt(at));
  }
  const column = new Int32Array(binary.length / 4);
  for (let at = 0; at < column.length; at += 1) {
    column[at] = view.getInt32(at * 4, true);
  }
  return column;
}

/** Builds the index of a standard dimension from the compact payload of §8.2. */
export function buildAttributeDimensionIndex(
  payload: AttributeMembersInput,
): AttributeDimensionIndex {
  const attributes: AttributeIndex[] = payload.attributes.map((attribute) => ({
    id: attribute.id,
    code: attribute.code,
    name: attribute.name,
    valueIds: attribute.values.ids,
    valueIdToIndex: new Map(attribute.values.ids.map((id, at) => [id, at])),
    codes: attribute.values.codes,
    descriptions: attribute.values.descriptions,
    sortOrders: attribute.values.sortOrder,
    valueIndex: decodeIndexColumn(attribute.valueIndex),
  }));
  return {
    id: payload.dimensionId,
    mainItem: payload.mainItem,
    itemCount: payload.ids.length,
    itemIds: payload.ids,
    idToIndex: new Map(payload.ids.map((id, at) => [id, at])),
    itemCodes: payload.codes,
    itemNames: payload.names,
    itemSortOrders: payload.sortOrder,
    attributes,
    attributeById: new Map(attributes.map((attribute) => [attribute.id, attribute])),
  };
}

/** One row attribute of a worksheet, resolved against its dimension. */
export interface RowAxis {
  readonly dimensionId: string;
  readonly attributeId: string;
  readonly dimension: AttributeDimensionIndex;
  /** Undefined when the axis is the dimension's main item. */
  readonly attribute: AttributeIndex | undefined;
  /** The name shown in the badge: the attribute's, or the main item's. */
  readonly name: string;
  /** For each value position (or main item position), its place in sort order. */
  readonly rank: Int32Array;
}

function ranking(sortOrders: readonly number[], labels: readonly string[]): Int32Array {
  const order = sortOrders.map((_, at) => at);
  order.sort(
    (a, b) =>
      (sortOrders[a] as number) - (sortOrders[b] as number) ||
      (labels[a] as string).localeCompare(labels[b] as string) ||
      a - b,
  );
  const rank = new Int32Array(order.length);
  order.forEach((at, place) => {
    rank[at] = place;
  });
  return rank;
}

/** Resolves a worksheet's rows. Throws when a dimension or attribute is unknown. */
export function resolveRowAxes(
  rows: readonly { dimensionId: string; attributeId: string }[],
  dimensions: ReadonlyMap<string, AttributeDimensionIndex>,
): RowAxis[] {
  return rows.map((row) => {
    const dimension = dimensions.get(row.dimensionId);
    if (dimension === undefined) {
      throw new RangeError(`unknown row dimension ${row.dimensionId}`);
    }
    if (row.attributeId === dimension.mainItem.attributeId) {
      return {
        dimensionId: row.dimensionId,
        attributeId: row.attributeId,
        dimension,
        attribute: undefined,
        name: dimension.mainItem.name,
        rank: ranking(dimension.itemSortOrders, dimension.itemNames),
      };
    }
    const attribute = dimension.attributeById.get(row.attributeId);
    if (attribute === undefined) {
      throw new RangeError(`unknown row attribute ${row.attributeId}`);
    }
    return {
      dimensionId: row.dimensionId,
      attributeId: row.attributeId,
      dimension,
      attribute,
      name: attribute.name,
      rank: ranking(attribute.sortOrders, attribute.descriptions),
    };
  });
}

/** The id of the value (or main item) at a position of an axis. */
function valueIdAt(axis: RowAxis, position: number): string {
  return axis.attribute === undefined
    ? (axis.dimension.itemIds[position] as string)
    : (axis.attribute.valueIds[position] as string);
}

/** What a row shows for a value: its description, or the main item's name. */
function labelAt(axis: RowAxis, position: number): string {
  return axis.attribute === undefined
    ? (axis.dimension.itemNames[position] as string)
    : (axis.attribute.descriptions[position] as string);
}

function codeAt(axis: RowAxis, position: number): string {
  return axis.attribute === undefined
    ? (axis.dimension.itemCodes[position] as string)
    : (axis.attribute.codes[position] as string);
}

// --- Row filter (§9.5) ----------------------------------------------------------------------

/**
 * A filter on rows: text, and for any attribute of a row dimension (on rows or not) a set of
 * chosen value ids. It chooses rows only: aggregates still include every main item in a row's
 * scope (D6).
 */
export interface AttributeRowFilter {
  readonly text?: string;
  /** attribute id → chosen value ids (a main item attribute: chosen main item ids). */
  readonly values?: ReadonlyMap<string, ReadonlySet<string>>;
}

export function isAttributeFilterActive(filter: AttributeRowFilter | undefined): boolean {
  return (
    filter !== undefined &&
    ((filter.text ?? '').trim() !== '' || (filter.values !== undefined && filter.values.size > 0))
  );
}

// --- Row tuples (§9.1) ----------------------------------------------------------------------

/** One cube as the tuples need it: its dimension ids and its intersections as main item positions. */
export interface TupleCube {
  readonly dimensionIds: readonly string[];
  /** Main item positions, row-major, `dimensionIds.length` per intersection. */
  readonly positions: Int32Array;
}

/**
 * The distinct value combinations of the row attributes, one `width`-long tuple of value (or
 * main item) positions each, sorted level by level by the values' sort order and description.
 * Every row at level k is a contiguous run of tuples that share their first k values.
 */
export interface RowTuples {
  readonly count: number;
  readonly width: number;
  readonly data: Int32Array;
}

export function buildRowTuples(
  cubes: readonly TupleCube[],
  axes: readonly RowAxis[],
  dimensions: ReadonlyMap<string, AttributeDimensionIndex>,
  filter?: AttributeRowFilter,
): RowTuples {
  const width = axes.length;
  const chunks: Int32Array[] = [];
  let total = 0;
  // Attribute filters, resolved to allowed value positions per attribute.
  const allowed: { dimensionId: string; attribute: AttributeIndex | undefined; ok: Uint8Array }[] =
    [];
  for (const [attributeId, valueIds] of filter?.values ?? []) {
    for (const dimension of dimensions.values()) {
      const attribute = dimension.attributeById.get(attributeId);
      const isMain = dimension.mainItem.attributeId === attributeId;
      if (attribute === undefined && !isMain) {
        continue;
      }
      const size = attribute === undefined ? dimension.itemCount : attribute.valueIds.length;
      const ids = attribute === undefined ? dimension.itemIds : attribute.valueIds;
      const ok = new Uint8Array(size);
      ids.forEach((id, at) => {
        ok[at] = valueIds.has(id) ? 1 : 0;
      });
      allowed.push({ dimensionId: dimension.id, attribute, ok });
    }
  }
  for (const cube of cubes) {
    const stride = cube.dimensionIds.length;
    const at = axes.map((axis) => cube.dimensionIds.indexOf(axis.dimensionId));
    if (at.some((position) => position < 0)) {
      continue; // The cube lacks a row dimension (D15): it makes no rows.
    }
    const checks = allowed
      .map((entry) => ({ ...entry, position: cube.dimensionIds.indexOf(entry.dimensionId) }))
      .filter((entry) => entry.position >= 0);
    const count = cube.positions.length / stride;
    const out = new Int32Array(count * width);
    let kept = 0;
    for (let row = 0; row < count; row += 1) {
      const base = row * stride;
      let pass = true;
      for (const check of checks) {
        const item = cube.positions[base + check.position] as number;
        const value =
          check.attribute === undefined ? item : (check.attribute.valueIndex[item] as number);
        if (check.ok[value] !== 1) {
          pass = false;
          break;
        }
      }
      if (!pass) {
        continue;
      }
      for (let k = 0; k < width; k += 1) {
        const axis = axes[k] as RowAxis;
        const item = cube.positions[base + (at[k] as number)] as number;
        out[kept * width + k] =
          axis.attribute === undefined ? item : (axis.attribute.valueIndex[item] as number);
      }
      kept += 1;
    }
    chunks.push(out.subarray(0, kept * width));
    total += kept;
  }
  const all = new Int32Array(total * width);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return sortUnique(all, total, axes);
}

function sortUnique(data: Int32Array, count: number, axes: readonly RowAxis[]): RowTuples {
  const width = axes.length;
  if (width === 0 || count === 0) {
    return { count: 0, width, data: new Int32Array(0) };
  }
  // Ranks per level, so the comparison is one typed array lookup per level.
  const ranked = new Int32Array(count * width);
  for (let row = 0; row < count; row += 1) {
    for (let k = 0; k < width; k += 1) {
      ranked[row * width + k] = (axes[k] as RowAxis).rank[
        data[row * width + k] as number
      ] as number;
    }
  }
  const order = Uint32Array.from({ length: count }, (_, at) => at);
  order.sort((a, b) => {
    for (let k = 0; k < width; k += 1) {
      const difference = (ranked[a * width + k] as number) - (ranked[b * width + k] as number);
      if (difference !== 0) {
        return difference;
      }
    }
    return 0;
  });
  const out = new Int32Array(count * width);
  let kept = 0;
  let previous = -1;
  for (const row of order) {
    let same = previous >= 0;
    for (let k = 0; same && k < width; k += 1) {
      same = ranked[row * width + k] === ranked[previous * width + k];
    }
    if (!same) {
      for (let k = 0; k < width; k += 1) {
        out[kept * width + k] = data[row * width + k] as number;
      }
      kept += 1;
    }
    previous = row;
  }
  return { count: kept, width, data: out.slice(0, kept * width) };
}

// --- Expansion (§9.2) -----------------------------------------------------------------------

export type ExpansionOverride = 'expanded' | 'collapsed';

/**
 * Expansion of the row axis: one `globalDepth` (0 to the number of row attributes) and overrides
 * keyed by path. Instances are immutable.
 */
export interface RowExpansion {
  readonly globalDepth: number;
  readonly overrides: ReadonlyMap<string, ExpansionOverride>;
}

export function createRowExpansion(globalDepth = 1): RowExpansion {
  return { globalDepth, overrides: new Map() };
}

/** The key of a path: its steps in row order, such as `a12:v301/a7:v44` (the All row is ``). */
export function rowPathKey(path: readonly PathStep[]): string {
  return path.map((step) => nodeKeySegment(step.attributeId, step.valueId)).join('/');
}

export function isRowExpanded(expansion: RowExpansion, key: string, level: number): boolean {
  return (
    (expansion.overrides.get(key) ?? (level < expansion.globalDepth ? 'expanded' : 'collapsed')) ===
    'expanded'
  );
}

/** Sets the depth and clears the overrides (D4). */
export function setRowDepth(depth: number, rowCount: number): RowExpansion {
  return createRowExpansion(Math.max(0, Math.min(rowCount, Math.trunc(depth))));
}

export function expandAllRows(rowCount: number): RowExpansion {
  return createRowExpansion(rowCount);
}

export function collapseAllRows(): RowExpansion {
  return createRowExpansion(0);
}

/** Stores an override, or removes it when it equals the default. */
export function toggleRow(expansion: RowExpansion, path: readonly PathStep[]): RowExpansion {
  const key = rowPathKey(path);
  const current = isRowExpanded(expansion, key, path.length);
  const next: ExpansionOverride = current ? 'collapsed' : 'expanded';
  const overrides = new Map(expansion.overrides);
  const byDefault: ExpansionOverride =
    path.length < expansion.globalDepth ? 'expanded' : 'collapsed';
  if (next === byDefault) {
    overrides.delete(key);
  } else {
    overrides.set(key, next);
  }
  return { globalDepth: expansion.globalDepth, overrides };
}

/** Expands every row above the path, so the row of the path is visible. */
export function revealRow(expansion: RowExpansion, path: readonly PathStep[]): RowExpansion {
  const overrides = new Map(expansion.overrides);
  for (let level = 0; level < path.length; level += 1) {
    const key = rowPathKey(path.slice(0, level));
    if (!isRowExpanded(expansion, key, level)) {
      const byDefault: ExpansionOverride = level < expansion.globalDepth ? 'expanded' : 'collapsed';
      if (byDefault === 'expanded') {
        overrides.delete(key);
      } else {
        overrides.set(key, 'expanded');
      }
    }
  }
  return { globalDepth: expansion.globalDepth, overrides };
}

// --- Projection (§9.3) ----------------------------------------------------------------------

export interface ProjectionMeasure {
  readonly id: string;
  readonly displayOrder: number;
  /** The dimension ids of the measure's cube (D15: a row dimension it lacks hides it). */
  readonly dimensionIds: readonly string[];
}

export interface GroupRow {
  readonly kind: 'group';
  readonly key: string;
  readonly path: readonly PathStep[];
  readonly level: number;
  readonly dimensionId: string | undefined;
  readonly attributeId: string | undefined;
  readonly valueId: string | undefined;
  readonly label: string;
  readonly attributeName: string | undefined;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
}

export interface MeasureRowOfPath {
  readonly kind: 'measure';
  readonly key: string;
  readonly path: readonly PathStep[];
  readonly measureId: string;
  /** D15: the measure's cube lacks one of the row dimensions, so it ignores them. */
  readonly nonDimensioned: readonly string[];
}

export type ProjectedRowOfPath = GroupRow | MeasureRowOfPath;

export type RowSort = 'order' | 'label';

export interface RowProjectionOfPathInput {
  readonly tuples: RowTuples;
  readonly axes: readonly RowAxis[];
  readonly expansion: RowExpansion;
  readonly measures: readonly ProjectionMeasure[];
  readonly hideNonDimensionedMeasures?: boolean;
  readonly sort?: RowSort;
  readonly filter?: AttributeRowFilter;
}

/** Whether a row's label or code matches the text, case-insensitively. */
function matches(text: string, axis: RowAxis, position: number): boolean {
  return (
    labelAt(axis, position).toLowerCase().includes(text) ||
    codeAt(axis, position).toLowerCase().includes(text)
  );
}

/**
 * For a text filter, per level k and tuple, whether the tuple's value at k or deeper matches:
 * a run matches when its own value or a descendant's does. Undefined without a text filter.
 */
function textMatches(
  tuples: RowTuples,
  axes: readonly RowAxis[],
  filter: AttributeRowFilter | undefined,
): Uint8Array[] | undefined {
  const text = (filter?.text ?? '').trim().toLowerCase();
  const width = axes.length;
  if (text === '' || tuples.count === 0) {
    return undefined;
  }
  const matching = Array.from({ length: width }, () => new Uint8Array(tuples.count));
  for (let row = 0; row < tuples.count; row += 1) {
    let any = 0;
    for (let k = width - 1; k >= 0; k -= 1) {
      const hit = matches(text, axes[k] as RowAxis, tuples.data[row * width + k] as number) ? 1 : 0;
      any = any | hit;
      (matching[k] as Uint8Array)[row] = any;
    }
  }
  return matching;
}

/**
 * The first and one-past-last tuple whose first `positions.length` values are `positions`, by
 * binary search over the level ranks the tuples are sorted by. Empty when no tuple has them.
 */
function runOf(
  tuples: RowTuples,
  axes: readonly RowAxis[],
  positions: readonly number[],
): { lo: number; hi: number } {
  const width = axes.length;
  const compare = (row: number): number => {
    for (let k = 0; k < positions.length; k += 1) {
      const rank = (axes[k] as RowAxis).rank;
      const difference =
        (rank[tuples.data[row * width + k] as number] as number) -
        (rank[positions[k] as number] as number);
      if (difference !== 0) {
        return difference;
      }
    }
    return 0;
  };
  let lo = 0;
  let hi = tuples.count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(mid) < 0) lo = mid + 1;
    else hi = mid;
  }
  const first = lo;
  hi = tuples.count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(mid) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return { lo: first, hi: lo };
}

/** The position of a step's value on its axis, or undefined when the axis has no such value. */
function positionOf(axis: RowAxis, step: PathStep): number | undefined {
  if (step.attributeId !== axis.attributeId) {
    return undefined;
  }
  return axis.attribute === undefined
    ? axis.dimension.idToIndex.get(step.valueId)
    : axis.attribute.valueIdToIndex.get(step.valueId);
}

interface AttributeProjection {
  project(): ProjectedRowOfPath[];
  /** Recomputes only the rows under the group row `key`; undefined when a full projection is needed. */
  splice(previous: readonly ProjectedRowOfPath[], key: string): ProjectedRowOfPath[] | undefined;
}

function createAttributeProjection(
  input: RowProjectionOfPathInput,
  matching: Uint8Array[] | undefined,
): AttributeProjection {
  const { tuples, axes, expansion } = input;
  const width = axes.length;
  let rows: ProjectedRowOfPath[] = [];
  const measures = [...input.measures].sort((a, b) => a.displayOrder - b.displayOrder);
  const rowDimensionIds = [...new Set(axes.map((axis) => axis.dimensionId))];
  const visible =
    input.hideNonDimensionedMeasures === true
      ? measures.filter((measure) =>
          rowDimensionIds.every((id) => measure.dimensionIds.includes(id)),
        )
      : measures;

  const measureRows = (key: string, path: readonly PathStep[]): void => {
    for (const measure of visible) {
      rows.push({
        kind: 'measure',
        key: `${key}#${escapeKeyPart(measure.id)}`,
        path,
        measureId: measure.id,
        nonDimensioned: rowDimensionIds.filter((id) => !measure.dimensionIds.includes(id)),
      });
    }
  };

  const runMatches = (level: number, lo: number, hi: number): boolean => {
    if (matching === undefined) {
      return true;
    }
    const column = matching[level] as Uint8Array;
    for (let row = lo; row < hi; row += 1) {
      if (column[row] === 1) {
        return true;
      }
    }
    return false;
  };

  const emit = (level: number, lo: number, hi: number, key: string, path: PathStep[]): void => {
    const hasChildren = level < width;
    const expanded = hasChildren && isRowExpanded(expansion, key, level);
    if (!expanded) {
      measureRows(key, path);
      return;
    }
    const axis = axes[level] as RowAxis;
    // Runs of equal value at this level.
    const runs: { position: number; lo: number; hi: number }[] = [];
    let start = lo;
    for (let row = lo + 1; row <= hi; row += 1) {
      if (
        row === hi ||
        tuples.data[row * width + level] !== tuples.data[(row - 1) * width + level]
      ) {
        runs.push({
          position: tuples.data[(row - 1) * width + level] as number,
          lo: start,
          hi: row,
        });
        start = row;
      }
    }
    if (input.sort === 'label') {
      runs.sort(
        (a, b) => labelAt(axis, a.position).localeCompare(labelAt(axis, b.position)) || a.lo - b.lo,
      );
    }
    for (const run of runs) {
      if (!runMatches(level, run.lo, run.hi)) {
        continue;
      }
      const step: PathStep = {
        attributeId: axis.attributeId,
        valueId: valueIdAt(axis, run.position),
      };
      const childKey = `${key}${level === 0 ? '' : '/'}${nodeKeySegment(step.attributeId, step.valueId)}`;
      const childPath = [...path, step];
      const childExpanded = level + 1 < width && isRowExpanded(expansion, childKey, level + 1);
      rows.push({
        kind: 'group',
        key: childKey,
        path: childPath,
        level: level + 1,
        dimensionId: axis.dimensionId,
        attributeId: axis.attributeId,
        valueId: step.valueId,
        label: labelAt(axis, run.position),
        attributeName: axis.name,
        hasChildren: level + 1 < width,
        expanded: childExpanded,
      });
      emit(level + 1, run.lo, run.hi, childKey, childPath);
    }
  };

  const project = (): ProjectedRowOfPath[] => {
    rows = [];
    rows.push({
      kind: 'group',
      key: '',
      path: [],
      level: 0,
      dimensionId: undefined,
      attributeId: undefined,
      valueId: undefined,
      label: 'All',
      attributeName: undefined,
      hasChildren: width > 0 && tuples.count > 0,
      expanded: width > 0 && tuples.count > 0 && isRowExpanded(expansion, '', 0),
    });
    if (tuples.count === 0 || width === 0) {
      measureRows('', []);
      return rows;
    }
    emit(0, 0, tuples.count, '', []);
    return rows;
  };

  const splice = (
    previous: readonly ProjectedRowOfPath[],
    key: string,
  ): ProjectedRowOfPath[] | undefined => {
    if (key === '') {
      return undefined; // The All row holds every row: nothing to keep.
    }
    const start = previous.findIndex((row) => row.kind === 'group' && row.key === key);
    const first = previous[start];
    if (first === undefined || first.kind !== 'group' || !first.hasChildren) {
      return undefined;
    }
    const positions: number[] = [];
    for (let k = 0; k < first.path.length; k += 1) {
      const position = positionOf(axes[k] as RowAxis, first.path[k] as PathStep);
      if (position === undefined) {
        return undefined;
      }
      positions.push(position);
    }
    const { lo, hi } = runOf(tuples, axes, positions);
    if (lo === hi) {
      return undefined;
    }
    // The rows under a group row are its measure rows (`key#…`) or its descendants (`key/…`),
    // contiguous after it: keys escape `/` and `#` in ids, so the prefixes are exact.
    const below = `${key}/`;
    const own = `${key}#`;
    let end = start + 1;
    while (end < previous.length) {
      const rowKey = (previous[end] as ProjectedRowOfPath).key;
      if (!rowKey.startsWith(below) && !rowKey.startsWith(own)) {
        break;
      }
      end += 1;
    }
    rows = [{ ...first, expanded: isRowExpanded(expansion, key, first.level) }];
    emit(first.level, lo, hi, key, [...first.path]);
    const result = previous.slice(0, start);
    for (const row of rows) result.push(row);
    for (let at = end; at < previous.length; at += 1) {
      result.push(previous[at] as ProjectedRowOfPath);
    }
    return result;
  };

  return { project, splice };
}

/**
 * Projects the tuples into the visible rows. The first row is All. A row at level k < n
 * has one child per distinct value at position k among its run, in tuple order. An expanded
 * row emits its children and no measure rows; a collapsed row, or a row at level n, emits one
 * measure row per worksheet measure directly under it (no extra All row between them). Text
 * keeps a row if its label or a descendant's label matches. Sorting reorders siblings only.
 */
export function projectAttributeRows(input: RowProjectionOfPathInput): ProjectedRowOfPath[] {
  return createAttributeProjection(
    input,
    textMatches(input.tuples, input.axes, input.filter),
  ).project();
}

const ATTRIBUTE_INPUT_KEYS: (keyof RowProjectionOfPathInput)[] = [
  'tuples',
  'axes',
  'measures',
  'hideNonDimensionedMeasures',
  'sort',
  'filter',
];

/** The one override key that differs between two row expansions, when that is the only change. */
function singleToggledRowKey(before: RowExpansion, after: RowExpansion): string | undefined {
  if (
    before.globalDepth !== after.globalDepth ||
    Math.abs(before.overrides.size - after.overrides.size) > 1
  ) {
    return undefined;
  }
  let changed: string | undefined;
  for (const [key, state] of before.overrides) {
    if (after.overrides.get(key) === state) continue;
    if (changed !== undefined) return undefined;
    changed = key;
  }
  for (const key of after.overrides.keys()) {
    if (before.overrides.has(key)) continue;
    if (changed !== undefined) return undefined;
    changed = key;
  }
  return changed;
}

/**
 * Returns a projector that reuses its last result while every input object is identical (by
 * reference), so re-renders that change nothing are free. When only the expansion changed by
 * one toggled row, only that row's subtree is projected again and spliced into the previous
 * rows (tech spec §9.3), which keeps an expand or collapse inside one frame on a 50k layout.
 * The text matches are kept while the tuples and the filter are the same objects. Any other
 * change, or a toggle that cannot be spliced, projects in full.
 */
export function createAttributeRowProjector(): (
  input: RowProjectionOfPathInput,
) => ProjectedRowOfPath[] {
  let last: { input: RowProjectionOfPathInput; rows: ProjectedRowOfPath[] } | undefined;
  let matches:
    | {
        tuples: RowTuples;
        axes: readonly RowAxis[];
        filter: AttributeRowFilter | undefined;
        matching: Uint8Array[] | undefined;
      }
    | undefined;
  const matchingOf = (input: RowProjectionOfPathInput): Uint8Array[] | undefined => {
    if (
      matches?.tuples !== input.tuples ||
      matches.axes !== input.axes ||
      matches.filter !== input.filter
    ) {
      matches = {
        tuples: input.tuples,
        axes: input.axes,
        filter: input.filter,
        matching: textMatches(input.tuples, input.axes, input.filter),
      };
    }
    return matches.matching;
  };
  return (input) => {
    const previous = last?.input;
    if (last && previous && ATTRIBUTE_INPUT_KEYS.every((key) => previous[key] === input[key])) {
      if (previous.expansion === input.expansion) {
        return last.rows;
      }
      const key = singleToggledRowKey(previous.expansion, input.expansion);
      if (key !== undefined) {
        const rows = createAttributeProjection(input, matchingOf(input)).splice(last.rows, key);
        if (rows !== undefined) {
          last = { input, rows };
          return rows;
        }
      }
    }
    const rows = createAttributeProjection(input, matchingOf(input)).project();
    last = { input, rows };
    return rows;
  };
}

// --- Search (§9.5) --------------------------------------------------------------------------

/**
 * Substring search over the descriptions and codes of the row attributes' values (and the names
 * and codes of main items on rows). Returns every path where a matching value appears, in tuple
 * order, within the tuples (so within the row filter).
 */
export function searchRowPaths(
  tuples: RowTuples,
  axes: readonly RowAxis[],
  query: string,
  /**
   * The row filter of the view. The tuples already hold only what its values keep; with its text,
   * a path is returned only when every row on it is one the text keeps (§9.5).
   */
  filter?: AttributeRowFilter,
): RowPath[] {
  const text = query.trim().toLowerCase();
  const width = axes.length;
  const found: RowPath[] = [];
  if (text === '' || tuples.count === 0) {
    return found;
  }
  const matching = textMatches(tuples, axes, filter);
  // Per level, how many tuples before each one match the filter text at that level or deeper.
  const before = matching?.map((column) => {
    const counts = new Int32Array(tuples.count + 1);
    column.forEach((hit, at) => {
      counts[at + 1] = (counts[at] as number) + hit;
    });
    return counts;
  });
  const shown = (row: number, level: number): boolean => {
    if (before === undefined) {
      return true;
    }
    const positions: number[] = [];
    for (let k = 0; k <= level; k += 1) {
      positions.push(tuples.data[row * width + k] as number);
      const { lo, hi } = runOf(tuples, axes, positions);
      const counts = before[k] as Int32Array;
      if ((counts[hi] as number) - (counts[lo] as number) === 0) {
        return false;
      }
    }
    return true;
  };
  for (let row = 0; row < tuples.count; row += 1) {
    // A prefix is new when it differs from the previous tuple's at any of its levels.
    let changed = row === 0 ? 0 : width;
    if (row > 0) {
      for (let k = 0; k < width; k += 1) {
        if (tuples.data[row * width + k] !== tuples.data[(row - 1) * width + k]) {
          changed = k;
          break;
        }
      }
    }
    for (let k = changed; k < width; k += 1) {
      const axis = axes[k] as RowAxis;
      if (matches(text, axis, tuples.data[row * width + k] as number) && shown(row, k)) {
        found.push(
          Array.from({ length: k + 1 }, (_, at) => ({
            attributeId: (axes[at] as RowAxis).attributeId,
            valueId: valueIdAt(axes[at] as RowAxis, tuples.data[row * width + at] as number),
          })),
        );
      }
    }
  }
  return found;
}
