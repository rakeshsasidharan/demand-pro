import type { AttributeValue } from '@demandpro/domain';
import type { DimensionIndex } from './dimension_index';

/**
 * Keeps members that match, plus their ancestors and their subtrees. All given conditions must
 * hold. Filters only choose rows: aggregates always include every descendant (D6).
 */
export interface MemberFilter {
  /** Case-insensitive substring of the member's name or code. */
  text?: string;
  /** Attribute equality; every listed attribute must match. */
  attributes?: Readonly<Record<string, AttributeValue>>;
  /**
   * Level membership (PS §5.8): only these members and their subtrees are shown, so a chosen
   * category keeps its whole subtree. The text and attribute conditions then apply inside those
   * subtrees. Ids that are not in the dimension match nothing. An empty list means no condition.
   */
  memberIds?: readonly string[];
}

/** True when the filter has at least one condition, so it can hide rows. */
export function isFilterActive(filter: MemberFilter | undefined): filter is MemberFilter {
  return (
    filter !== undefined &&
    ((filter.text?.trim() ?? '') !== '' ||
      Object.keys(filter.attributes ?? {}).length > 0 ||
      (filter.memberIds?.length ?? 0) > 0)
  );
}

/** scope[i] = 1 when member i is a chosen member or lies below one. */
function scopeOf(index: DimensionIndex, memberIds: readonly string[]): Uint8Array {
  const scope = new Uint8Array(index.size);
  for (const id of memberIds) {
    const member = index.idToIndex.get(id);
    if (member !== undefined) scope[member] = 1;
  }
  for (let position = 0; position < index.size; position++) {
    const member = index.dfsOrder[position] as number;
    const parent = index.parent[member] as number;
    if (parent !== -1 && scope[parent] === 1) scope[member] = 1;
  }
  return scope;
}

/**
 * Whether a member matches on its own: it lies inside the chosen subtrees (when members are
 * chosen) and meets the text and attribute conditions.
 */
function matcher(index: DimensionIndex, filter: MemberFilter): (member: number) => boolean {
  const text = filter.text?.trim().toLowerCase() ?? '';
  const attributes = Object.entries(filter.attributes ?? {});
  const memberIds = filter.memberIds ?? [];
  const scope = memberIds.length > 0 ? scopeOf(index, memberIds) : undefined;
  return (member) => {
    if (scope !== undefined && scope[member] !== 1) return false;
    if (text !== '') {
      const name = (index.names[member] as string).toLowerCase();
      const code = (index.codes[member] as string).toLowerCase();
      if (!name.includes(text) && !code.includes(text)) return false;
    }
    for (const [attribute, wanted] of attributes) {
      if (index.attributes[attribute]?.[member] !== wanted) return false;
    }
    return true;
  };
}

/**
 * keep[i] = 1 when member i matches, a descendant matches (so ancestors of matches stay), or an
 * ancestor matches (a matched member keeps its subtree). Runs in O(n).
 */
export function filterKeepSet(index: DimensionIndex, filter: MemberFilter): Uint8Array {
  const matches = matcher(index, filter);
  const keep = new Uint8Array(index.size);
  const inSubtree = new Uint8Array(index.size);
  for (let position = 0; position < index.size; position++) {
    const member = index.dfsOrder[position] as number;
    const parent = index.parent[member] as number;
    if ((parent !== -1 && inSubtree[parent] === 1) || matches(member)) {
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
