import type { OverrideReason } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { moveReason, nextSortOrder, sortedReasons } from './reason_codes';

const reason = (id: string, code: string, sortOrder: number): OverrideReason => ({
  id,
  code,
  name: code,
  active: true,
  sortOrder,
});

describe('reason code order', () => {
  it('sorts by sortOrder, then by code', () => {
    const list = [reason('1', 'B', 2), reason('2', 'A', 2), reason('3', 'C', 1)];
    expect(sortedReasons(list).map((item) => item.code)).toEqual(['C', 'A', 'B']);
    // The list it was given is left alone.
    expect(list.map((item) => item.code)).toEqual(['B', 'A', 'C']);
  });

  it('puts a new code after the last one', () => {
    expect(nextSortOrder([])).toBe(1);
    expect(nextSortOrder([reason('1', 'A', 4), reason('2', 'B', 2)])).toBe(5);
  });

  it('swaps the orders of two neighbours that differ', () => {
    const list = [reason('1', 'A', 10), reason('2', 'B', 20), reason('3', 'C', 30)];
    expect(moveReason(list, 1, 'up')).toEqual([
      { id: '2', sortOrder: 10 },
      { id: '1', sortOrder: 20 },
    ]);
    expect(moveReason(list, 1, 'down')).toEqual([
      { id: '2', sortOrder: 30 },
      { id: '3', sortOrder: 20 },
    ]);
  });

  it('numbers the list again when neighbours tie, and changes only what differs', () => {
    const list = [reason('1', 'A', 0), reason('2', 'B', 0), reason('3', 'C', 0)];
    // Moving B up puts it first: B=1, A=2, C=3 (C stays where its number is right after).
    expect(moveReason(list, 1, 'up')).toEqual([
      { id: '2', sortOrder: 1 },
      { id: '1', sortOrder: 2 },
      { id: '3', sortOrder: 3 },
    ]);
  });

  it('changes nothing past either end', () => {
    const list = [reason('1', 'A', 1), reason('2', 'B', 2)];
    expect(moveReason(list, 0, 'up')).toEqual([]);
    expect(moveReason(list, 1, 'down')).toEqual([]);
  });
});
