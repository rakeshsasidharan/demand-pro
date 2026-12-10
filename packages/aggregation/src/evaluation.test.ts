import type { Aggregation } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { AggregationConfigError, defineAggregator } from './aggregator';
import { effectiveRule, evaluationOrder, planEvaluation } from './evaluation';
import { createAggregatorRegistry } from './registry';

const dimensions = { cubeDimensionIds: ['product', 'location'], timeDimensionId: 'time' };
const registry = createAggregatorRegistry();

describe('evaluationOrder', () => {
  it('defaults to the cube dimension order, then time (§6.1 rule 3)', () => {
    expect(evaluationOrder({ default: 'sum' }, dimensions)).toEqual([
      'product',
      'location',
      'time',
    ]);
  });

  it('follows an explicit order', () => {
    expect(
      evaluationOrder({ default: 'sum', order: ['time', 'location', 'product'] }, dimensions),
    ).toEqual(['time', 'location', 'product']);
  });

  it.each([
    ['an unknown dimension', ['product', 'location', 'time', 'colour'], 'unknown_dimension'],
    ['a missing dimension', ['product', 'time'], 'order_incomplete'],
    ['a duplicate', ['product', 'product', 'location', 'time'], 'order_duplicate'],
  ])('rejects %s', (_label, order, code) => {
    try {
      evaluationOrder({ default: 'sum', order }, dimensions);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as AggregationConfigError).issues.map((issue) => issue.code)).toContain(code);
    }
  });
});

describe('effectiveRule', () => {
  it('uses the override for its dimension and the default elsewhere', () => {
    const aggregation: Aggregation = {
      default: 'sum',
      overrides: [{ dimensionId: 'time', rule: 'last' }],
    };
    expect(effectiveRule(aggregation, 'time')).toBe('last');
    expect(effectiveRule(aggregation, 'product')).toBe('sum');
  });
});

describe('planEvaluation', () => {
  it.each(['sum', 'average', 'min', 'max', 'weightedAverage'] as const)(
    'takes the single-pass fast path when every dimension uses %s',
    (rule) => {
      const plan = planEvaluation({ default: rule, weightMeasureId: 'w' }, dimensions, registry);
      expect(plan.mode).toBe('single-pass');
      if (plan.mode === 'single-pass') {
        expect(plan.rule).toBe(rule);
        expect(plan.aggregator.id).toBe(rule);
        expect(plan.dimensionIds).toEqual(['product', 'location', 'time']);
      }
    },
  );

  it('takes the fast path when overrides repeat the default rule', () => {
    const plan = planEvaluation(
      { default: 'sum', overrides: [{ dimensionId: 'time', rule: 'sum' }] },
      dimensions,
      registry,
    );
    expect(plan.mode).toBe('single-pass');
  });

  it('reduces dimension by dimension when rules differ (inventory: sum, but last in time)', () => {
    const plan = planEvaluation(
      { default: 'sum', overrides: [{ dimensionId: 'time', rule: 'last' }] },
      dimensions,
      registry,
    );
    expect(plan.mode).toBe('reduce');
    if (plan.mode === 'reduce') {
      expect(plan.steps.map((step) => [step.dimensionId, step.rule])).toEqual([
        ['product', 'sum'],
        ['location', 'sum'],
        ['time', 'last'],
      ]);
      expect(plan.steps[2]?.aggregator.ordered).toBe(true);
    }
  });

  it('reduces in an explicit order, applying each dimension its own rule', () => {
    const plan = planEvaluation(
      {
        default: 'sum',
        overrides: [{ dimensionId: 'time', rule: 'last' }],
        order: ['time', 'product', 'location'],
      },
      dimensions,
      registry,
    );
    expect(plan.mode === 'reduce' && plan.steps.map((step) => step.dimensionId)).toEqual([
      'time',
      'product',
      'location',
    ]);
  });

  it('never fast-paths an ordered rule, even when every dimension uses it', () => {
    for (const rule of ['first', 'last'] as const) {
      expect(planEvaluation({ default: rule }, dimensions, registry).mode).toBe('reduce');
    }
  });

  it('supports a custom aggregator and fast-paths it when it is unordered', () => {
    const custom = createAggregatorRegistry().register(
      'always-one',
      defineAggregator({
        id: 'always-one',
        init: () => 0,
        add: (state: number) => state,
        merge: (a: number) => a,
        finalize: () => 1,
        ordered: false,
        homogeneous: false,
      }),
    );
    const plan = planEvaluation(
      { default: 'custom', customAggregator: 'always-one' },
      dimensions,
      custom,
    );
    expect(plan.mode).toBe('single-pass');
    const mixed = planEvaluation(
      {
        default: 'sum',
        overrides: [{ dimensionId: 'time', rule: 'custom' }],
        customAggregator: 'always-one',
      },
      dimensions,
      custom,
    );
    expect(mixed.mode).toBe('reduce');
  });

  it('fails with a configuration error for an unregistered custom key', () => {
    expect(() =>
      planEvaluation({ default: 'custom', customAggregator: 'missing' }, dimensions, registry),
    ).toThrow(AggregationConfigError);
  });

  it('fails for an override on a dimension the cube does not have', () => {
    expect(() =>
      planEvaluation(
        { default: 'sum', overrides: [{ dimensionId: 'colour', rule: 'max' }] },
        dimensions,
        registry,
      ),
    ).toThrow(/colour/);
  });
});
