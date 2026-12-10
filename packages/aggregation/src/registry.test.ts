import type { Aggregation } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { AggregationConfigError, defineAggregator, type Aggregator } from './aggregator';
import { BUILT_IN_AGGREGATORS } from './builtins';
import {
  AggregatorRegistry,
  assertValidAggregation,
  createAggregatorRegistry,
  listRules,
  validateAggregation,
} from './registry';

interface RangeState {
  readonly lo: number | null;
  readonly hi: number | null;
}

/** max − min, a custom aggregator that is deliberately not homogeneous in spirit: it declares so. */
function spread(homogeneous: boolean): Aggregator<RangeState> {
  const pick = (a: number | null, b: number | null, f: (x: number, y: number) => number) =>
    a === null ? b : b === null ? a : f(a, b);
  return {
    id: 'ignored-by-registry',
    init: () => ({ lo: null, hi: null }),
    add: (state, value) =>
      value === null
        ? state
        : { lo: pick(state.lo, value, Math.min), hi: pick(state.hi, value, Math.max) },
    merge: (a, b) => ({ lo: pick(a.lo, b.lo, Math.min), hi: pick(a.hi, b.hi, Math.max) }),
    finalize: (state) => (state.lo === null || state.hi === null ? null : state.hi - state.lo),
    ordered: false,
    homogeneous,
  };
}

const sumAggregation: Aggregation = { default: 'sum' };

describe('AggregatorRegistry', () => {
  it('returns the built-in aggregators without registration', () => {
    const registry = createAggregatorRegistry();
    for (const rule of [
      'sum',
      'average',
      'weightedAverage',
      'min',
      'max',
      'first',
      'last',
    ] as const) {
      expect(registry.get(rule)).toBe(BUILT_IN_AGGREGATORS[rule]);
    }
  });

  it('registers custom aggregators by key and keeps registries independent', () => {
    const registry = new AggregatorRegistry().register('range', defineAggregator(spread(true)));
    expect(registry.hasCustom('range')).toBe(true);
    expect(registry.get('custom', 'range').homogeneous).toBe(true);
    expect(registry.customKeys()).toEqual(['range']);
    expect(createAggregatorRegistry().hasCustom('range')).toBe(false);
    expect(listRules(registry)).toEqual([
      'sum',
      'average',
      'weightedAverage',
      'min',
      'max',
      'first',
      'last',
      'range',
    ]);
  });

  it('runs a registered custom aggregator', () => {
    const registry = createAggregatorRegistry().register('range', defineAggregator(spread(false)));
    const aggregator = registry.get('custom', 'range');
    const state = [3, null, 9, 5].reduce<unknown>(
      (s, v) => aggregator.add(s, v),
      aggregator.init(),
    );
    expect(aggregator.finalize(state)).toBe(6);
  });

  it.each(['sum', 'average', 'weightedAverage', 'min', 'max', 'first', 'last', 'custom'])(
    'refuses to shadow the built-in rule name %s',
    (key) => {
      expect(() =>
        createAggregatorRegistry().register(key, defineAggregator(spread(true))),
      ).toThrow(/reserved/);
    },
  );

  it.each(['', '1abc', 'has space', 'semi;colon', 'x=1'])('rejects the key %j', (key) => {
    expect(() => createAggregatorRegistry().register(key, defineAggregator(spread(true)))).toThrow(
      /must start with a letter/,
    );
  });

  it('rejects a duplicate key', () => {
    const registry = createAggregatorRegistry().register('range', defineAggregator(spread(true)));
    expect(() => registry.register('range', defineAggregator(spread(true)))).toThrow(
      /already registered/,
    );
  });

  it('rejects an object that is not a complete aggregator', () => {
    const registry = createAggregatorRegistry();
    expect(() => registry.register('broken', { id: 'broken' } as never)).toThrow(/must implement/);
    const noFlags = { ...spread(true), homogeneous: undefined } as never;
    expect(() => registry.register('flags', noFlags)).toThrow(/declare/);
  });

  it('only ever looks up registered code, never evaluates data', () => {
    const registry = createAggregatorRegistry();
    expect(() => registry.get('custom', 'constructor')).toThrow(AggregationConfigError);
    expect(() => registry.get('custom', '__proto__')).toThrow(AggregationConfigError);
    expect(() => registry.get('custom', 'return 1')).toThrow(AggregationConfigError);
  });
});

describe('validateAggregation (measure validation time)', () => {
  const registry = createAggregatorRegistry().register('range', defineAggregator(spread(true)));

  it('accepts built-in rules and a registered custom key', () => {
    expect(validateAggregation(sumAggregation, registry)).toEqual([]);
    expect(
      validateAggregation(
        { default: 'sum', overrides: [{ dimensionId: 'time', rule: 'last' }] },
        registry,
      ),
    ).toEqual([]);
    expect(
      validateAggregation({ default: 'custom', customAggregator: 'range' }, registry, {
        editable: true,
      }),
    ).toEqual([]);
  });

  it('reports an unknown custom key as a configuration error', () => {
    const issues = validateAggregation({ default: 'custom', customAggregator: 'nope' }, registry);
    expect(issues).toEqual([
      {
        code: 'unknown_custom_aggregator',
        path: ['aggregation', 'customAggregator'],
        message: 'custom aggregator "nope" is not registered',
      },
    ]);
    expect(() =>
      assertValidAggregation({ default: 'custom', customAggregator: 'nope' }, registry),
    ).toThrow(AggregationConfigError);
  });

  it('finds an unknown key used only by a per-dimension override', () => {
    const issues = validateAggregation(
      {
        default: 'sum',
        overrides: [{ dimensionId: 'time', rule: 'custom' }],
        customAggregator: 'nope',
      },
      registry,
    );
    expect(issues.map((issue) => issue.code)).toEqual(['unknown_custom_aggregator']);
  });

  it('reports a custom rule without a key', () => {
    expect(validateAggregation({ default: 'custom' }, registry).map((issue) => issue.code)).toEqual(
      ['missing_custom_aggregator'],
    );
  });

  it('requires a weight measure for weightedAverage', () => {
    expect(
      validateAggregation({ default: 'weightedAverage' }, registry).map((i) => i.code),
    ).toEqual(['missing_weight_measure']);
    expect(
      validateAggregation({ default: 'weightedAverage', weightMeasureId: 'w' }, registry),
    ).toEqual([]);
  });

  it('rejects a non-homogeneous custom aggregator on an editable measure only', () => {
    const strict = createAggregatorRegistry().register('range', defineAggregator(spread(false)));
    const aggregation: Aggregation = { default: 'custom', customAggregator: 'range' };
    expect(validateAggregation(aggregation, strict)).toEqual([]);
    expect(validateAggregation(aggregation, strict, { editable: false })).toEqual([]);
    const issues = validateAggregation(aggregation, strict, { editable: true });
    expect(issues.map((issue) => issue.code)).toEqual(['not_homogeneous']);
    expect(issues[0]?.message).toContain('spread proportionally');
  });

  it('collects every issue at once and exposes them on the error', () => {
    const aggregation: Aggregation = {
      default: 'weightedAverage',
      overrides: [{ dimensionId: 't', rule: 'custom' }],
    };
    try {
      assertValidAggregation(aggregation, registry);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(AggregationConfigError);
      expect((error as AggregationConfigError).issues.map((issue) => issue.code).sort()).toEqual([
        'missing_custom_aggregator',
        'missing_weight_measure',
      ]);
      expect((error as Error).message).toContain('aggregation.customAggregator');
    }
  });
});
