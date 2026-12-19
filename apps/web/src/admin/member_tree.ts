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

/**
 * Members at each level, indexed like `levelIndex` (0 is the root "All", 1 the first level), for
 * the counts shown with the levels.
 */
export function membersPerLevel(tree: MemberTree, levelCount: number): number[] {
  const counts = Array.from({ length: levelCount + 1 }, () => 0);
  for (const member of tree.byId.values()) {
    if (member.levelIndex >= 0 && member.levelIndex <= levelCount) {
      counts[member.levelIndex] = (counts[member.levelIndex] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * The rows that match a search on name or code, case ignored, with every ancestor of a match
 * shown open so the match is reached in place. Rows keep tree order; the root stays implicit.
 */
export function searchTree(tree: MemberTree, search: string): VisibleRow[] {
  const needle = search.trim().toLowerCase();
  const root = tree.rootId === undefined ? undefined : tree.byId.get(tree.rootId);
  if (root === undefined || needle === '') {
    return [];
  }
  const keep = new Set<string>();
  const open = new Set<string>();
  for (const member of tree.byId.values()) {
    if (member.id === tree.rootId) {
      continue;
    }
    if (member.name.toLowerCase().includes(needle) || member.code.toLowerCase().includes(needle)) {
      keep.add(member.id);
      let cursor = member.parentId;
      while (cursor !== undefined && cursor !== tree.rootId) {
        keep.add(cursor);
        open.add(cursor);
        cursor = tree.byId.get(cursor)?.parentId;
      }
    }
  }
  const rows: VisibleRow[] = [];
  const visit = (id: string, depth: number): void => {
    const member = tree.byId.get(id);
    if (member === undefined || !keep.has(id)) {
      return;
    }
    const isOpen = open.has(id);
    rows.push({ member, depth, expanded: isOpen, hasChildren: member.childIds.length > 0 });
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

/** A small, valid members CSV for one dimension: one member per level, each under the last. */
export function membersSampleCsv(dimension: {
  code: string;
  levels: ReadonlyArray<{ name: string }>;
}): string {
  const quote = (value: string): string =>
    /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  const lines = ['dimension_code,code,name,parent_code,depth,sort_order,attributes'];
  dimension.levels.forEach((level, depth) => {
    const code = `EXAMPLE_${depth + 1}`;
    const parent = depth === 0 ? '' : `EXAMPLE_${depth}`;
    const attributes = depth === dimension.levels.length - 1 ? '{"colour":"grey"}' : '';
    lines.push(
      [dimension.code, code, `Example ${level.name}`, parent, String(depth), '1', attributes]
        .map(quote)
        .join(','),
    );
  });
  return `${lines.join('\n')}\n`;
}
