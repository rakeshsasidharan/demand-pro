import type { CompactMembers } from '@demandpro/domain';

/** One member of a dimension's member tree, as the pickers show it. */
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
