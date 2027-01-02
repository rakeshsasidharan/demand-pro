import { describe, expect, it } from 'vitest';
import {
  FLAG_ALL_HELD,
  FLAG_ALL_OVERRIDDEN,
  FLAG_SOME_HELD,
  FLAG_SOME_OVERRIDDEN,
  holdCoverage,
  markerTitles,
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
