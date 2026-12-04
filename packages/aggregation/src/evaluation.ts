import type { Aggregation, AggregationRule } from '@demandpro/domain';
import {
  AggregationConfigError,
  type AggregationConfigIssue,
  type AnyAggregator,
} from './aggregator';
import type { AggregatorRegistry } from './registry';

export interface EvaluationDimensions {
  /** The cube's non-time dimensions, in cube order. */
  readonly cubeDimensionIds: readonly string[];
  /** The implicit time dimension (D14). */
  readonly timeDimensionId: string;
}

/** One reduction step: collapse `dimensionId` with `rule`, grouping by the dimensions left. */
export interface ReductionStep {
  readonly dimensionId: string;
  readonly rule: AggregationRule;
  readonly aggregator: AnyAggregator;
}

/**
 * How the engine evaluates a measure (tech spec §6.1 rule 3, §6.3).
 *
 * - `single-pass`: every effective rule is the same unordered, mergeable rule, so order does
 *   not matter and the cube folds all leaves in scope into one state.
 * - `reduce`: dimensions are reduced one at a time in `steps` order, each step applying that
 *   dimension's rule to the groups that remain.
 */
export type EvaluationPlan =
  | {
      readonly mode: 'single-pass';
      readonly rule: AggregationRule;
      readonly aggregator: AnyAggregator;
      /** Dimensions in evaluation order (not significant for the result). */
      readonly dimensionIds: readonly string[];
    }
  | {
      readonly mode: 'reduce';
      readonly steps: readonly ReductionStep[];
    };

/** Dimension ids in evaluation order: `aggregation.order`, or cube order then time. */
export function evaluationOrder(
  aggregation: Aggregation,
  dimensions: EvaluationDimensions,
): string[] {
  const all = [...dimensions.cubeDimensionIds, dimensions.timeDimensionId];
  const order = aggregation.order;
  if (order === undefined) return all;

  const issues: AggregationConfigIssue[] = [];
  const known = new Set(all);
  const seen = new Set<string>();
  order.forEach((id, index) => {
    if (!known.has(id)) {
      issues.push({
        code: 'unknown_dimension',
        path: ['aggregation', 'order', index],
        message: `dimension "${id}" is not a dimension of this cube`,
      });
    } else if (seen.has(id)) {
      issues.push({
        code: 'order_duplicate',
        path: ['aggregation', 'order', index],
        message: `dimension "${id}" is listed more than once`,
      });
    }
    seen.add(id);
  });
  for (const id of all) {
    if (!seen.has(id)) {
      issues.push({
        code: 'order_incomplete',
        path: ['aggregation', 'order'],
        message: `dimension "${id}" is missing from the evaluation order`,
      });
    }
  }
  if (issues.length > 0) throw new AggregationConfigError(issues);
  return [...order];
}

/** The rule that applies to a dimension: its override, else the measure's default. */
export function effectiveRule(aggregation: Aggregation, dimensionId: string): AggregationRule {
  return (
    aggregation.overrides?.find((override) => override.dimensionId === dimensionId)?.rule ??
    aggregation.default
  );
}

/**
 * Plans the evaluation of a measure. Takes the single-pass fast path when every effective rule
 * is the same unordered rule; otherwise reduces one dimension at a time in
 * {@link evaluationOrder}. Ordered rules (`first`, `last`) never use the fast path, because
 * their result depends on the order inputs are visited in.
 *
 * Throws {@link AggregationConfigError} for an unknown override dimension, an invalid order or
 * an unregistered custom aggregator.
 */
export function planEvaluation(
  aggregation: Aggregation,
  dimensions: EvaluationDimensions,
  registry: AggregatorRegistry,
): EvaluationPlan {
  const order = evaluationOrder(aggregation, dimensions);
  const known = new Set(order);
  const unknownOverrides = (aggregation.overrides ?? []).flatMap((override, index) =>
    known.has(override.dimensionId)
      ? []
      : [
          {
            code: 'unknown_dimension' as const,
            path: ['aggregation', 'overrides', index, 'dimensionId'] as const,
            message: `dimension "${override.dimensionId}" is not a dimension of this cube`,
          },
        ],
  );
  if (unknownOverrides.length > 0) throw new AggregationConfigError(unknownOverrides);

  const steps: ReductionStep[] = order.map((dimensionId) => {
    const rule = effectiveRule(aggregation, dimensionId);
    return { dimensionId, rule, aggregator: registry.get(rule, aggregation.customAggregator) };
  });

  const [firstStep] = steps;
  if (
    firstStep !== undefined &&
    !firstStep.aggregator.ordered &&
    steps.every((step) => step.rule === firstStep.rule)
  ) {
    return {
      mode: 'single-pass',
      rule: firstStep.rule,
      aggregator: firstStep.aggregator,
      dimensionIds: order,
    };
  }
  return { mode: 'reduce', steps };
}
