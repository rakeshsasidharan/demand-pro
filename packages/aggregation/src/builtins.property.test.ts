import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AnyAggregator } from './aggregator';
import { BUILT_IN_AGGREGATORS, BUILT_IN_RULES, type BuiltInRule } from './builtins';

/** Integers keep sums exact; the tolerance below covers the division in averages. */
const value = fc.option(fc.integer({ min: -1_000, max: 1_000 }), { nil: null });
const weight = fc.option(fc.integer({ min: 0, max: 100 }), { nil: null });
const pair = fc.tuple(value, weight);
const pairs = fc.array(pair, { maxLength: 40 });

function close(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

type Pair = readonly [number | null, number | null];

function fold(aggregator: AnyAggregator, inputs: readonly Pair[]): unknown {
  return inputs.reduce((state, [v, w]) => aggregator.add(state, v, w), aggregator.init());
}

function singlePass(aggregator: AnyAggregator, inputs: readonly Pair[]): number | null {
  return aggregator.finalize(fold(aggregator, inputs));
}

/** Splits `inputs` into contiguous chunks at the given cut points. */
function chunk(inputs: readonly Pair[], cuts: readonly number[]): Pair[][] {
  const points = [...new Set(cuts.map((cut) => cut % (inputs.length + 1)))].sort((a, b) => a - b);
  const chunks: Pair[][] = [];
  let start = 0;
  for (const point of [...points, inputs.length]) {
    chunks.push(inputs.slice(start, point));
    start = point;
  }
  return chunks;
}

const cuts = fc.array(fc.nat({ max: 60 }), { maxLength: 6 });

describe.each(BUILT_IN_RULES)('%s property tests (tech spec §6.2)', (rule: BuiltInRule) => {
  const aggregator = BUILT_IN_AGGREGATORS[rule];

  it('merging contiguous partitions, left to right, equals a single pass', () => {
    fc.assert(
      fc.property(pairs, cuts, (inputs, cutPoints) => {
        const merged = chunk(inputs, cutPoints)
          .map((part) => fold(aggregator, part))
          .reduce((a, b) => aggregator.merge(a, b), aggregator.init());
        expect(close(aggregator.finalize(merged), singlePass(aggregator, inputs))).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('merges as a balanced tree, not only left to right (associativity)', () => {
    fc.assert(
      fc.property(pairs, (inputs) => {
        const states = inputs.map((input) => fold(aggregator, [input]));
        const reduceTree = (items: unknown[]): unknown => {
          if (items.length === 0) return aggregator.init();
          if (items.length === 1) return items[0];
          const mid = items.length >> 1;
          return aggregator.merge(reduceTree(items.slice(0, mid)), reduceTree(items.slice(mid)));
        };
        expect(close(aggregator.finalize(reduceTree(states)), singlePass(aggregator, inputs))).toBe(
          true,
        );
      }),
      { numRuns: 300 },
    );
  });

  it('has an identity: merging the empty state changes nothing', () => {
    fc.assert(
      fc.property(pairs, (inputs) => {
        const state = fold(aggregator, inputs);
        const expected = aggregator.finalize(state);
        expect(
          close(aggregator.finalize(aggregator.merge(state, aggregator.init())), expected),
        ).toBe(true);
        expect(
          close(aggregator.finalize(aggregator.merge(aggregator.init(), state)), expected),
        ).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('gives null for all-missing inputs and a number otherwise (zero is real)', () => {
    fc.assert(
      fc.property(pairs, (inputs) => {
        const result = singlePass(aggregator, inputs);
        const usable = inputs.filter(
          ([v, w]) => v !== null && (rule !== 'weightedAverage' || w !== null),
        );
        if (usable.length === 0) expect(result).toBeNull();
        if (rule !== 'weightedAverage' && usable.length > 0) expect(result).not.toBeNull();
      }),
      { numRuns: 300 },
    );
  });

  it('is homogeneous: f(k·x) = k·f(x) for k ≥ 0, scaling values and not weights', () => {
    expect(aggregator.homogeneous).toBe(true);
    fc.assert(
      fc.property(pairs, fc.integer({ min: 0, max: 50 }), (inputs, k) => {
        const scaled = inputs.map(([v, w]): Pair => [v === null ? null : v * k, w]);
        const base = singlePass(aggregator, inputs);
        const result = singlePass(aggregator, scaled);
        expect(close(result, base === null ? null : base * k)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

describe('unordered aggregators are also order-independent', () => {
  it.each(BUILT_IN_RULES.filter((rule) => !BUILT_IN_AGGREGATORS[rule].ordered))(
    '%s gives the same result for any input order',
    (rule) => {
      const aggregator = BUILT_IN_AGGREGATORS[rule];
      fc.assert(
        fc.property(
          fc
            .array(pair, { maxLength: 30 })
            .chain((inputs) =>
              fc.tuple(
                fc.constant(inputs),
                fc.shuffledSubarray(inputs, { minLength: inputs.length }),
              ),
            ),
          ([inputs, shuffled]) => {
            expect(close(singlePass(aggregator, shuffled), singlePass(aggregator, inputs))).toBe(
              true,
            );
          },
        ),
        { numRuns: 200 },
      );
    },
  );

  it('first and last do depend on order', () => {
    expect(
      singlePass(BUILT_IN_AGGREGATORS.first, [
        [1, null],
        [2, null],
      ]),
    ).toBe(1);
    expect(
      singlePass(BUILT_IN_AGGREGATORS.first, [
        [2, null],
        [1, null],
      ]),
    ).toBe(2);
    expect(
      singlePass(BUILT_IN_AGGREGATORS.last, [
        [1, null],
        [2, null],
      ]),
    ).toBe(2);
  });
});
