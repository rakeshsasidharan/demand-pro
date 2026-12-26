import { describe, expect, it } from 'vitest';
import { summariseRange } from './range_stats';

describe('summariseRange', () => {
  it('counts every cell, and sums and counts the numbers', () => {
    expect(summariseRange([1, 2.5, null, -0.5])).toEqual({
      cells: 4,
      numeric: 3,
      sum: 3,
      loading: false,
    });
  });

  it('says a sum is not final while cells are loading', () => {
    expect(summariseRange([1, undefined])).toMatchObject({ cells: 2, numeric: 1, loading: true });
  });

  it('is empty for no cells', () => {
    expect(summariseRange([])).toEqual({ cells: 0, numeric: 0, sum: 0, loading: false });
  });
});
