export const PACKAGE_NAME = '@demandpro/aggregation';

export { AggregationConfigError, assertFiniteInput, defineAggregator } from './aggregator';
export type {
  Aggregator,
  AggregationConfigIssue,
  AggregationConfigIssueCode,
  AnyAggregator,
} from './aggregator';
export {
  BUILT_IN_AGGREGATORS,
  BUILT_IN_RULES,
  average,
  first,
  isBuiltInRule,
  last,
  max,
  min,
  sum,
  weightedAverage,
} from './builtins';
export type { BuiltInRule } from './builtins';
export {
  AggregatorRegistry,
  assertValidAggregation,
  createAggregatorRegistry,
  listRules,
  validateAggregation,
} from './registry';
export type { ValidateAggregationOptions } from './registry';
export { effectiveRule, evaluationOrder, planEvaluation } from './evaluation';
export type { EvaluationDimensions, EvaluationPlan, ReductionStep } from './evaluation';
