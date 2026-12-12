import type { CompactMembers } from '@demandpro/domain';

/** One member of the editable tree. */
export interface TreeMember {
  id: string;
  code: string;
  name: string;
  parentId: string | undefined;
  /** Index into the dimension's levels (0 is the root "All"). */
  levelIndex: number;
  sortOrder: number;
  isLeaf: boolean;
  attributes: Record<string, string | number | boolean | null>;
  childIds: string[];
}

export interface MemberTree {
  byId: Map<string, TreeMember>;
  rootId: string | undefined;
}

/** Builds the tree from the columnar members payload; children keep the server's sort order. */
export function buildMemberTree(members: CompactMembers): MemberTree {
  const byId = new Map<string, TreeMember>();
  let rootId: string | undefined;
  members.ids.forEach((id, index) => {
    const parentIndex = members.parentIndex[index] ?? -1;
    const attributes: TreeMember['attributes'] = {};
    for (const [name, column] of Object.entries(members.attributes ?? {})) {
      const value = column[index];
      if (value !== undefined && value !== null) {
        attributes[name] = value;
      }
    }
    byId.set(id, {
      id,
      code: members.codes[index] ?? '',
      name: members.names[index] ?? '',
      parentId: parentIndex >= 0 ? members.ids[parentIndex] : undefined,
      levelIndex: members.levelIndex[index] ?? 0,
      sortOrder: members.sortOrder[index] ?? 0,
      isLeaf: members.isLeaf[index] ?? false,
      attributes,
      childIds: [],
    });
    if (parentIndex < 0) {
      rootId = id;
    }
  });
  for (const member of byId.values()) {
    if (member.parentId !== undefined) {
      byId.get(member.parentId)?.childIds.push(member.id);
    }
  }
  for (const member of byId.values()) {
    member.childIds.sort((a, b) => {
      const left = byId.get(a);
      const right = byId.get(b);
      return (left?.sortOrder ?? 0) - (right?.sortOrder ?? 0) || Number(a) - Number(b);
    });
  }
  return { byId, rootId };
}

export interface VisibleRow {
  member: TreeMember;
  depth: number;
  expanded: boolean;
  hasChildren: boolean;
}

/** The rows to show: the root's descendants (the root "All" is implicit), honouring `expanded`. */
export function flattenTree(tree: MemberTree, expanded: ReadonlySet<string>): VisibleRow[] {
  const rows: VisibleRow[] = [];
  const root = tree.rootId === undefined ? undefined : tree.byId.get(tree.rootId);
  if (root === undefined) {
    return rows;
  }
  const visit = (id: string, depth: number): void => {
    const member = tree.byId.get(id);
    if (member === undefined) {
      return;
    }
    const hasChildren = member.childIds.length > 0;
    const isOpen = hasChildren && expanded.has(id);
    rows.push({ member, depth, expanded: isOpen, hasChildren });
    if (isOpen) {
      for (const child of member.childIds) {
        visit(child, depth + 1);
      }
    }
  };
  for (const child of root.childIds) {
    visit(child, 0);
  }
  return rows;
}

/** Ids of every member that has children, to expand all. */
export function parentIds(tree: MemberTree): Set<string> {
  const ids = new Set<string>();
  for (const member of tree.byId.values()) {
    if (member.childIds.length > 0 && member.id !== tree.rootId) {
      ids.add(member.id);
    }
  }
  return ids;
}

/**
 * Members the given member may move under: parents at the same level as its current parent
 * (the server's rule), excluding itself and its own descendants.
 */
export function validNewParents(tree: MemberTree, memberId: string): TreeMember[] {
  const member = tree.byId.get(memberId);
  const current = member?.parentId === undefined ? undefined : tree.byId.get(member.parentId);
  if (member === undefined || current === undefined) {
    return [];
  }
  return [...tree.byId.values()]
    .filter(
      (candidate) =>
        candidate.levelIndex === current.levelIndex &&
        candidate.id !== current.id &&
        candidate.id !== memberId &&
        !isDescendant(tree, candidate.id, memberId),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function isDescendant(tree: MemberTree, id: string, ancestorId: string): boolean {
  let cursor = tree.byId.get(id)?.parentId;
  while (cursor !== undefined) {
    if (cursor === ancestorId) {
      return true;
    }
    cursor = tree.byId.get(cursor)?.parentId;
  }
  return false;
}

/** The path "All › A › B" shown in confirmations. */
export function pathOf(tree: MemberTree, id: string): string {
  const names: string[] = [];
  let cursor: string | undefined = id;
  while (cursor !== undefined) {
    const member = tree.byId.get(cursor);
    if (member === undefined) {
      break;
    }
    names.unshift(member.name);
    cursor = member.parentId;
  }
  return names.join(' › ');
}

/** The rows of a viewport: fixed row height, with `overscan` extra rows either side. */
export function visibleWindow(
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  total: number,
  overscan = 6,
): { start: number; end: number } {
  const first = Math.floor(scrollTop / rowHeight);
  const count = Math.ceil(viewportHeight / rowHeight);
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(total, first + count + overscan),
  };
}
