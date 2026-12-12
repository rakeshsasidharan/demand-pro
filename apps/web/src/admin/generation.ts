import { MAX_GENERATED_INTERSECTIONS } from '@demandpro/domain';
import { buildMemberTree, type MemberTree } from './member_tree';

/** Number of leaf members at or below each selected member (a leaf counts as itself). */
export function leafCount(tree: MemberTree, selectedIds: readonly string[]): number {
  const leaves = new Set<string>();
  const visit = (id: string): void => {
    const member = tree.byId.get(id);
    if (member === undefined) {
      return;
    }
    if (member.childIds.length === 0) {
      leaves.add(id);
      return;
    }
    member.childIds.forEach(visit);
  };
  selectedIds.forEach(visit);
  return leaves.size;
}

export interface GenerationPreview {
  /** Leaves chosen in each dimension, in cube order. */
  perDimension: number[];
  combinations: number;
  tooMany: boolean;
}

/** What the selection would create: the product of the leaf counts, flagged above the server limit. */
export function previewGeneration(
  trees: ReadonlyArray<MemberTree>,
  selections: ReadonlyArray<readonly string[]>,
): GenerationPreview {
  const perDimension = trees.map((tree, index) => leafCount(tree, selections[index] ?? []));
  const combinations = perDimension.reduce((product, count) => product * count, 1);
  return {
    perDimension,
    combinations,
    tooMany: combinations > MAX_GENERATED_INTERSECTIONS,
  };
}

export { buildMemberTree };
