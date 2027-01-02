import { describe, expect, it } from 'vitest';
import {
  FLAG_ALL_HELD,
  FLAG_ALL_OVERRIDDEN,
  FLAG_SOME_HELD,
  FLAG_SOME_OVERRIDDEN,
  detailTitles,
  holdCoverage,
  markerTitles,
  percentChange,
  overrideCoverage,
  stateWords,
} from './cell_flags';

const ALL_OVERRIDDEN = FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN;
const ALL_HELD = FLAG_SOME_HELD | FLAG_ALL_HELD;

describe('cell flags', () => {
  it('reads the override bits', () => {
    expect(overrideCoverage(0)).toBe('none');
    expect(overrideCoverage(FLAG_SOME_OVERRIDDEN)).toBe('some');
    expect(overrideCoverage(ALL_OVERRIDDEN)).toBe('all');
    // A server that sets only the "all" bit still means all.
    expect(overrideCoverage(FLAG_ALL_OVERRIDDEN)).toBe('all');
    expect(overrideCoverage(ALL_HELD)).toBe('none');
  });

  it('reads the hold bits', () => {
    expect(holdCoverage(0)).toBe('none');
    expect(holdCoverage(FLAG_SOME_HELD)).toBe('some');
    expect(holdCoverage(ALL_HELD)).toBe('all');
    expect(holdCoverage(ALL_OVERRIDDEN)).toBe('none');
  });

  it('names overridden, partly overridden, held, partly held and locked, in that order', () => {
    expect(stateWords(0, false)).toEqual([]);
    expect(stateWords(ALL_OVERRIDDEN, false)).toEqual(['overridden']);
    expect(stateWords(FLAG_SOME_OVERRIDDEN, false)).toEqual(['partly overridden']);
    expect(stateWords(ALL_HELD, false)).toEqual(['held']);
    expect(stateWords(FLAG_SOME_HELD, false)).toEqual(['partly held']);
    expect(stateWords(ALL_OVERRIDDEN | ALL_HELD, true)).toEqual(['overridden', 'held', 'locked']);
    expect(stateWords(FLAG_SOME_OVERRIDDEN | FLAG_SOME_HELD, false)).toEqual([
      'partly overridden',
      'partly held',
    ]);
  });

  it('words the tooltips for a leaf and for an aggregate', () => {
    expect(markerTitles(0, '1,250', false)).toEqual([]);
    expect(markerTitles(ALL_OVERRIDDEN, '1,250', false)).toEqual(['Override: 1,250']);
    expect(markerTitles(ALL_OVERRIDDEN, '1,250', true)).toEqual(['Every cell below is overridden']);
    expect(markerTitles(FLAG_SOME_OVERRIDDEN, '1,250', true)).toEqual([
      'Some cells below are overridden',
    ]);
    expect(markerTitles(ALL_HELD, '1,250', false)).toEqual(['Held: excluded from spreads']);
    expect(markerTitles(FLAG_SOME_HELD, '1,250', true)).toEqual(['Some cells below are held']);
    expect(markerTitles(ALL_OVERRIDDEN | FLAG_SOME_HELD, '5', false)).toEqual([
      'Override: 5',
      'Some cells below are held',
    ]);
  });
});

describe('detail titles', () => {
  const format = {
    number: (value: number | null) => (value === null ? '—' : value.toLocaleString('en-US')),
    date: () => '12 Dec',
  };
  const stamp = { user: 'Rakesh', at: '2026-12-12T09:00:00Z', reasonName: 'Promotion' };

  it('writes the percentage from the baseline, and nothing without one', () => {
    expect(percentChange(1250, 1100)).toBe('+13.6%');
    expect(percentChange(900, 1000)).toBe('-10.0%');
    expect(percentChange(5, 0)).toBeUndefined();
    expect(percentChange(null, 10)).toBeUndefined();
    expect(percentChange(10, null)).toBeUndefined();
  });

  it('describes an overridden leaf as in the UI spec', () => {
    expect(
      detailTitles(
        {
          leafCount: 1,
          overriddenCount: 1,
          heldCount: 0,
          value: 1250,
          baseline: 1100,
          override: stamp,
        },
        format,
      ),
    ).toEqual(['Override: 1,250 (baseline 1,100, +13.6%) · Rakesh · 12 Dec · Promotion']);
  });

  it('drops what the server did not know', () => {
    expect(
      detailTitles(
        {
          leafCount: 1,
          overriddenCount: 1,
          heldCount: 0,
          value: 10,
          override: { user: null, at: null, reasonName: null },
        },
        format,
      ),
    ).toEqual(['Override: 10']);
  });

  it('counts the cells of a partly overridden or held aggregate', () => {
    expect(
      detailTitles({ leafCount: 26, overriddenCount: 4, heldCount: 4, value: 1 }, format),
    ).toEqual(['Overrides on 4 of 26 cells', '4 of 26 cells held']);
  });

  it('says who held a held cell', () => {
    expect(
      detailTitles(
        {
          leafCount: 1,
          overriddenCount: 0,
          heldCount: 1,
          value: 1,
          hold: { user: 'Rakesh', at: 'x' },
        },
        format,
      ),
    ).toEqual(['Held: excluded from spreads · Rakesh · 12 Dec']);
  });

  it('has no lines for a cell without markers', () => {
    expect(
      detailTitles({ leafCount: 3, overriddenCount: 0, heldCount: 0, value: 1 }, format),
    ).toEqual([]);
  });
});
