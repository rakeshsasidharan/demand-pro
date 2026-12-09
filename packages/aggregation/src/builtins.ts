import {
  assertFiniteInput,
  defineAggregator,
  type Aggregator,
  type AnyAggregator,
} from './aggregator';

/** Rule names of the built-in aggregators, matching `AggregationRule` in the domain package. */
export const BUILT_IN_RULES = [
  'sum',
  'average',
  'weightedAverage',
  'min',
  'max',
  'first',
  'last',
] as const;
export type BuiltInRule = (typeof BUILT_IN_RULES)[number];

interface SumState {
  readonly total: number;
  /** Non-null inputs seen. Zero means "all null", which finalizes to null (§6.1). */
  readonly count: number;
}

function accumulate(state: SumState, value: number | null): SumState {
  if (value === null) return state;
  assertFiniteInput(value, 'value');
  return { total: state.total + value, count: state.count + 1 };
}

function mergeSums(a: SumState, b: SumState): SumState {
  return { total: a.total + b.total, count: a.count + b.count };
}

export const sum: Aggregator<SumState> = {
  id: 'sum',
  init: () => ({ total: 0, count: 0 }),
  add: (state, value) => accumulate(state, value),
  merge: mergeSums,
  finalize: (state) => (state.count === 0 ? null : state.total),
  ordered: false,
  homogeneous: true,
};

export const average: Aggregator<SumState> = {
  id: 'average',
  init: () => ({ total: 0, count: 0 }),
  add: (state, value) => accumulate(state, value),
  merge: mergeSums,
  finalize: (state) => (state.count === 0 ? null : state.total / state.count),
  ordered: false,
  homogeneous: true,
};

interface WeightedState {
  /** Σ value × weight over valid pairs. */
  readonly weighted: number;
  /** Σ weight over valid pairs. */
  readonly weight: number;
  readonly count: number;
}

/**
 * Σ(value × weight) / Σ(weight). A pair with a null value or a null weight is skipped, and a
 * weight total of 0 gives null (§6.1). A zero value or a zero weight is a real input.
 */
export const weightedAverage: Aggregator<WeightedState> = {
  id: 'weightedAverage',
  init: () => ({ weighted: 0, weight: 0, count: 0 }),
  add: (state, value, weight = null) => {
    if (value === null || weight === null) return state;
    assertFiniteInput(value, 'value');
    assertFiniteInput(weight, 'weight');
    return {
      weighted: state.weighted + value * weight,
      weight: state.weight + weight,
      count: state.count + 1,
    };
  },
  merge: (a, b) => ({
    weighted: a.weighted + b.weighted,
    weight: a.weight + b.weight,
    count: a.count + b.count,
  }),
  finalize: (state) =>
    state.count === 0 || state.weight === 0 ? null : state.weighted / state.weight,
  ordered: false,
  homogeneous: true,
};

interface ValueState {
  readonly value: number | null;
}

const NO_VALUE: ValueState = Object.freeze({ value: null });

function extremum(
  id: 'min' | 'max',
  pick: (a: number, b: number) => number,
): Aggregator<ValueState> {
  const combine = (a: number | null, b: number | null): number | null =>
    a === null ? b : b === null ? a : pick(a, b);
  return {
    id,
    init: () => NO_VALUE,
    add: (state, value) => {
      if (value === null) return state;
      assertFiniteInput(value, 'value');
      return { value: combine(state.value, value) };
    },
    merge: (a, b) => ({ value: combine(a.value, b.value) }),
    finalize: (state) => state.value,
    ordered: false,
    homogeneous: true,
  };
}

export const min = extremum('min', Math.min);
export const max = extremum('max', Math.max);

/** First non-null input in dimension order. Needs inputs in order (`ordered`). */
export const first: Aggregator<ValueState> = {
  id: 'first',
  init: () => NO_VALUE,
  add: (state, value) => {
    if (value === null) return state;
    assertFiniteInput(value, 'value');
    return state.value === null ? { value } : state;
  },
  // `a` precedes `b`, so `a` wins whenever it has a value.
  merge: (a, b) => (a.value === null ? b : a),
  finalize: (state) => state.value,
  ordered: true,
  homogeneous: true,
};

/** Last non-null input in dimension order. Needs inputs in order (`ordered`). */
export const last: Aggregator<ValueState> = {
  id: 'last',
  init: () => NO_VALUE,
  add: (state, value) => {
    if (value === null) return state;
    assertFiniteInput(value, 'value');
    return { value };
  },
  merge: (a, b) => (b.value === null ? a : b),
  finalize: (state) => state.value,
  ordered: true,
  homogeneous: true,
};

export const BUILT_IN_AGGREGATORS: Readonly<Record<BuiltInRule, AnyAggregator>> = Object.freeze({
  sum: defineAggregator(sum),
  average: defineAggregator(average),
  weightedAverage: defineAggregator(weightedAverage),
  min: defineAggregator(min),
  max: defineAggregator(max),
  first: defineAggregator(first),
  last: defineAggregator(last),
});

export function isBuiltInRule(rule: string): rule is BuiltInRule {
  return (BUILT_IN_RULES as readonly string[]).includes(rule);
}
