import { describe, expect, it } from 'vitest';
import type { AnyAggregator } from './aggregator';
import { BUILT_IN_AGGREGATORS, BUILT_IN_RULES, isBuiltInRule } from './builtins';

type Input = number | null | readonly [number | null, number | null];

/** Single-pass reduction of `inputs`; a tuple is a `[value, weight]` pair. */
function run(aggregator: AnyAggregator, inputs: readonly Input[]): number | null {
  let state = aggregator.init();
  for (const input of inputs) {
    state = Array.isArray(input)
      ? aggregator.add(state, input[0] ?? null, input[1] ?? null)
      : aggregator.add(state, input as number | null);
  }
  return aggregator.finalize(state);
}

const sum = BUILT_IN_AGGREGATORS.sum;
const average = BUILT_IN_AGGREGATORS.average;
const weightedAverage = BUILT_IN_AGGREGATORS.weightedAverage;
const min = BUILT_IN_AGGREGATORS.min;
const max = BUILT_IN_AGGREGATORS.max;
const first = BUILT_IN_AGGREGATORS.first;
const last = BUILT_IN_AGGREGATORS.last;

describe('built-in registry contents', () => {
  it('has exactly the seven built-in rules, each with its own id', () => {
    expect(BUILT_IN_RULES).toEqual([
      'sum',
      'average',
      'weightedAverage',
      'min',
      'max',
      'first',
      'last',
    ]);
    for (const rule of BUILT_IN_RULES) {
      expect(BUILT_IN_AGGREGATORS[rule].id).toBe(rule);
      expect(isBuiltInRule(rule)).toBe(true);
    }
    expect(isBuiltInRule('custom')).toBe(false);
  });

  it('marks only first and last as ordered, and every built-in as homogeneous', () => {
    expect(BUILT_IN_RULES.filter((rule) => BUILT_IN_AGGREGATORS[rule].ordered)).toEqual([
      'first',
      'last',
    ]);
    expect(BUILT_IN_RULES.every((rule) => BUILT_IN_AGGREGATORS[rule].homogeneous)).toBe(true);
  });
});

describe.each(['sum', 'average', 'min', 'max', 'first', 'last'] as const)(
  '%s: null and zero rules (§6.1)',
  (rule) => {
    const aggregator = BUILT_IN_AGGREGATORS[rule];

    it('returns null for no inputs and for all-null inputs', () => {
      expect(run(aggregator, [])).toBeNull();
      expect(run(aggregator, [null])).toBeNull();
      expect(run(aggregator, [null, null, null])).toBeNull();
    });

    it('treats zero as a real value, not as missing', () => {
      expect(run(aggregator, [0])).toBe(0);
      expect(run(aggregator, [null, 0, null])).toBe(0);
      expect(run(aggregator, [0, 0, 0])).toBe(0);
    });

    it('ignores nulls among real values', () => {
      expect(run(aggregator, [null, 5, null])).toBe(5);
    });

    it('does not mutate the states it is given', () => {
      const empty = aggregator.init();
      const one = aggregator.add(empty, 4);
      aggregator.add(one, 6);
      aggregator.merge(one, one);
      expect(aggregator.finalize(empty)).toBeNull();
      expect(aggregator.finalize(one)).toBe(4);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
      'rejects the non-finite value %s',
      (value) => {
        expect(() => aggregator.add(aggregator.init(), value)).toThrow(RangeError);
      },
    );
  },
);

describe('sum', () => {
  it('adds values, skipping nulls', () => {
    expect(run(sum, [1, 2, null, 3.5, -1.5])).toBe(5);
  });

  it('is zero, not null, when the values cancel out', () => {
    expect(run(sum, [5, -5])).toBe(0);
  });
});

describe('average', () => {
  it('divides by the count of non-null values only', () => {
    expect(run(average, [2, null, 4, null])).toBe(3);
  });

  it('counts zeros', () => {
    expect(run(average, [0, 0, 6])).toBe(2);
  });
});

describe('weightedAverage', () => {
  it('computes Σ(value × weight) / Σ(weight)', () => {
    expect(
      run(weightedAverage, [
        [10, 1],
        [20, 3],
      ]),
    ).toBe(17.5);
  });

  it('ignores pairs where the value or the weight is null', () => {
    expect(
      run(weightedAverage, [
        [10, 1],
        [null, 5],
        [99, null],
        [null, null],
        [20, 3],
      ]),
    ).toBe(17.5);
  });

  it('returns null when every pair is incomplete', () => {
    expect(
      run(weightedAverage, [
        [null, 1],
        [2, null],
      ]),
    ).toBeNull();
    expect(run(weightedAverage, [])).toBeNull();
  });

  it('returns null when the weights total zero', () => {
    expect(
      run(weightedAverage, [
        [10, 0],
        [20, 0],
      ]),
    ).toBeNull();
    expect(
      run(weightedAverage, [
        [10, 2],
        [20, -2],
      ]),
    ).toBeNull();
  });

  it('counts a zero value as real: the average of 0 and 10 at equal weight is 5', () => {
    expect(
      run(weightedAverage, [
        [0, 1],
        [10, 1],
      ]),
    ).toBe(5);
  });

  it('returns 0, not null, for a zero value with a positive weight', () => {
    expect(run(weightedAverage, [[0, 4]])).toBe(0);
  });

  it('treats a missing weight argument as a null weight', () => {
    const state = weightedAverage.add(weightedAverage.init(), 5);
    expect(weightedAverage.finalize(state)).toBeNull();
  });

  it('rejects a non-finite weight', () => {
    expect(() => weightedAverage.add(weightedAverage.init(), 1, Number.NaN)).toThrow(RangeError);
  });

  it('merges partial groups to the same result as one pass', () => {
    const left = weightedAverage.add(weightedAverage.add(weightedAverage.init(), 10, 1), 20, 3);
    const right = weightedAverage.add(weightedAverage.init(), 30, 4);
    expect(weightedAverage.finalize(weightedAverage.merge(left, right))).toBe(
      run(weightedAverage, [
        [10, 1],
        [20, 3],
        [30, 4],
      ]),
    );
  });
});

describe('min and max', () => {
  it('pick the extreme, skipping nulls', () => {
    expect(run(min, [4, null, -2, 9])).toBe(-2);
    expect(run(max, [4, null, -2, 9])).toBe(9);
  });

  it('count zero as a candidate', () => {
    expect(run(min, [3, 0, 7])).toBe(0);
    expect(run(max, [-3, 0, -7])).toBe(0);
  });

  it('merge a group with no values as an identity', () => {
    const some = min.add(min.init(), 5);
    expect(min.finalize(min.merge(some, min.init()))).toBe(5);
    expect(min.finalize(min.merge(min.init(), some))).toBe(5);
    expect(min.finalize(min.merge(min.init(), min.init()))).toBeNull();
  });
});

describe('first and last', () => {
  it('take the first and last non-null value in input order', () => {
    expect(run(first, [null, 3, 5, null])).toBe(3);
    expect(run(last, [null, 3, 5, null])).toBe(5);
  });

  it('take a zero, since zero is a real value', () => {
    expect(run(first, [null, 0, 5])).toBe(0);
    expect(run(last, [5, 0, null])).toBe(0);
  });

  it('merge by order: the earlier group wins for first, the later for last', () => {
    const early = first.add(first.init(), 1);
    const late = first.add(first.init(), 2);
    expect(first.finalize(first.merge(early, late))).toBe(1);
    expect(first.finalize(first.merge(late, early))).toBe(2);
    const lastEarly = last.add(last.init(), 1);
    const lastLate = last.add(last.init(), 2);
    expect(last.finalize(last.merge(lastEarly, lastLate))).toBe(2);
  });

  it('skip an empty group on either side', () => {
    const value = first.add(first.init(), 7);
    expect(first.finalize(first.merge(first.init(), value))).toBe(7);
    expect(first.finalize(first.merge(value, first.init()))).toBe(7);
    expect(last.finalize(last.merge(last.add(last.init(), 7), last.init()))).toBe(7);
  });
});
