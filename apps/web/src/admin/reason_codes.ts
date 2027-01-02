import type { OverrideReason } from '@demandpro/domain';

/** Reason codes in display order: by `sortOrder`, then by code, so ties are stable. */
export function sortedReasons(reasons: readonly OverrideReason[]): OverrideReason[] {
  return [...reasons].sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
}

/** The `sortOrder` a new reason code gets to land at the end of the list. */
export function nextSortOrder(reasons: readonly OverrideReason[]): number {
  return reasons.reduce((most, reason) => Math.max(most, reason.sortOrder), 0) + 1;
}

/** One reason code whose `sortOrder` must change to reorder the list. */
export interface OrderChange {
  readonly id: string;
  readonly sortOrder: number;
}

/**
 * The changes that move the reason at `index` (in {@link sortedReasons} order) one place up or
 * down. Neighbours with different orders swap them. When they tie, a swap would change nothing,
 * so the list is numbered 1, 2, 3… in its new order and only the codes that differ are changed.
 * Moving past either end changes nothing.
 */
export function moveReason(
  reasons: readonly OverrideReason[],
  index: number,
  direction: 'up' | 'down',
): OrderChange[] {
  const list = sortedReasons(reasons);
  const other = direction === 'up' ? index - 1 : index + 1;
  const a = list[index];
  const b = list[other];
  if (a === undefined || b === undefined) {
    return [];
  }
  if (a.sortOrder !== b.sortOrder) {
    return [
      { id: a.id, sortOrder: b.sortOrder },
      { id: b.id, sortOrder: a.sortOrder },
    ];
  }
  list[index] = b;
  list[other] = a;
  return list.flatMap((reason, position) =>
    reason.sortOrder === position + 1 ? [] : [{ id: reason.id, sortOrder: position + 1 }],
  );
}
