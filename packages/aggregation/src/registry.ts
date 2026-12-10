import type { Aggregation, AggregationRule } from '@demandpro/domain';
import {
  AggregationConfigError,
  type AggregationConfigIssue,
  type AnyAggregator,
} from './aggregator';
import { BUILT_IN_AGGREGATORS, BUILT_IN_RULES, isBuiltInRule } from './builtins';

/** Registry keys for custom aggregators: a letter, then letters, digits, `_`, `.` or `-`. */
const CUSTOM_KEY = /^[A-Za-z][A-Za-z0-9_.-]*$/;

/**
 * Aggregators by rule. Built-ins are always present; custom aggregators are registered in code
 * under a key. Nothing is ever evaluated from data (PS §7.3): a measure can only name a key.
 */
export class AggregatorRegistry {
  private readonly custom = new Map<string, AnyAggregator>();

  /** Registers a custom aggregator under `key`. Throws when the key is taken or reserved. */
  public register(key: string, aggregator: AnyAggregator): this {
    if (!CUSTOM_KEY.test(key)) {
      throw new RangeError(
        `custom aggregator key "${key}" must start with a letter and use only letters, digits, "_", "." or "-"`,
      );
    }
    if (isBuiltInRule(key) || key === 'custom') {
      throw new RangeError(`custom aggregator key "${key}" is reserved for a built-in rule`);
    }
    if (this.custom.has(key)) {
      throw new RangeError(`custom aggregator "${key}" is already registered`);
    }
    for (const member of ['init', 'add', 'merge', 'finalize'] as const) {
      if (typeof aggregator[member] !== 'function') {
        throw new TypeError(`custom aggregator "${key}" must implement ${member}()`);
      }
    }
    if (typeof aggregator.ordered !== 'boolean' || typeof aggregator.homogeneous !== 'boolean') {
      throw new TypeError(`custom aggregator "${key}" must declare "ordered" and "homogeneous"`);
    }
    this.custom.set(key, aggregator);
    return this;
  }

  public hasCustom(key: string): boolean {
    return this.custom.has(key);
  }

  public customKeys(): string[] {
    return [...this.custom.keys()].sort();
  }

  /**
   * The aggregator for `rule`. For `custom`, `customKey` selects it. Throws
   * {@link AggregationConfigError} for an unregistered key.
   */
  public get(rule: AggregationRule, customKey?: string): AnyAggregator {
    if (rule === 'custom') {
      const aggregator = customKey === undefined ? undefined : this.custom.get(customKey);
      if (aggregator === undefined) {
        throw new AggregationConfigError([
          {
            code:
              customKey === undefined ? 'missing_custom_aggregator' : 'unknown_custom_aggregator',
            path: ['aggregation', 'customAggregator'],
            message:
              customKey === undefined
                ? 'a custom rule needs customAggregator'
                : `custom aggregator "${customKey}" is not registered`,
          },
        ]);
      }
      return aggregator;
    }
    return BUILT_IN_AGGREGATORS[rule];
  }
}

export function createAggregatorRegistry(): AggregatorRegistry {
  return new AggregatorRegistry();
}

/** Names of every rule a measure may use, for configuration screens. */
export function listRules(registry: AggregatorRegistry): string[] {
  return [...BUILT_IN_RULES, ...registry.customKeys()];
}

export interface ValidateAggregationOptions {
  /** Editable measures must use homogeneous aggregators, because edits are spread (§7). */
  readonly editable?: boolean;
}

/** The rules a measure uses, with the config path each came from. */
function usedRules(
  aggregation: Aggregation,
): { rule: AggregationRule; path: (string | number)[] }[] {
  return [
    { rule: aggregation.default, path: ['aggregation', 'default'] },
    ...(aggregation.overrides ?? []).map((override, index) => ({
      rule: override.rule,
      path: ['aggregation', 'overrides', index, 'rule'],
    })),
  ];
}

/**
 * Checks a measure's aggregation against the registry (tech spec §6.2). An unknown custom key
 * is a configuration error at measure validation time, not at query time. Returns every issue;
 * an empty array means the aggregation is valid.
 */
export function validateAggregation(
  aggregation: Aggregation,
  registry: AggregatorRegistry,
  options: ValidateAggregationOptions = {},
): AggregationConfigIssue[] {
  const issues: AggregationConfigIssue[] = [];
  const rules = usedRules(aggregation);

  if (rules.some(({ rule }) => rule === 'custom')) {
    const key = aggregation.customAggregator;
    if (key === undefined || key === '') {
      issues.push({
        code: 'missing_custom_aggregator',
        path: ['aggregation', 'customAggregator'],
        message: 'a custom rule needs customAggregator',
      });
    } else if (!registry.hasCustom(key)) {
      issues.push({
        code: 'unknown_custom_aggregator',
        path: ['aggregation', 'customAggregator'],
        message: `custom aggregator "${key}" is not registered`,
      });
    }
  }
  if (rules.some(({ rule }) => rule === 'weightedAverage') && !aggregation.weightMeasureId) {
    issues.push({
      code: 'missing_weight_measure',
      path: ['aggregation', 'weightMeasureId'],
      message: 'weightedAverage needs weightMeasureId',
    });
  }
  if (options.editable === true) {
    for (const { rule, path } of rules) {
      if (rule !== 'custom') continue;
      const key = aggregation.customAggregator;
      if (
        key !== undefined &&
        registry.hasCustom(key) &&
        !registry.get('custom', key).homogeneous
      ) {
        issues.push({
          code: 'not_homogeneous',
          path,
          message: `custom aggregator "${key}" is not homogeneous, so an editable measure cannot use it: edits are spread proportionally`,
        });
        break;
      }
    }
  }
  return issues;
}

/** Like {@link validateAggregation}, but throws {@link AggregationConfigError} on any issue. */
export function assertValidAggregation(
  aggregation: Aggregation,
  registry: AggregatorRegistry,
  options: ValidateAggregationOptions = {},
): void {
  const issues = validateAggregation(aggregation, registry, options);
  if (issues.length > 0) throw new AggregationConfigError(issues);
}
