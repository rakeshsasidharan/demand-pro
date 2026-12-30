import { z } from 'zod';
import type { Cube } from './cube';
import { IdSchema } from './primitives';

export const AggregationRuleSchema = z.enum([
  'sum',
  'average',
  'weightedAverage',
  'min',
  'max',
  'first',
  'last',
  'custom',
]);
export type AggregationRule = z.infer<typeof AggregationRuleSchema>;

export const AggregationOverrideSchema = z.strictObject({
  dimensionId: IdSchema,
  rule: AggregationRuleSchema,
});
export type AggregationOverride = z.infer<typeof AggregationOverrideSchema>;

export const AggregationSchema = z.strictObject({
  default: AggregationRuleSchema,
  /** Per-dimension rules, including the time dimension id. */
  overrides: z.array(AggregationOverrideSchema).optional(),
  /** Dimension ids; default is cube order, then time. */
  order: z.array(IdSchema).optional(),
  /** Weight for weightedAverage; must be a measure of the same cube. */
  weightMeasureId: IdSchema.optional(),
  /** Registry key for the custom rule. */
  customAggregator: z.string().min(1, 'must not be empty').optional(),
});
export type Aggregation = z.infer<typeof AggregationSchema>;

export const SpreadFallbackSchema = z.enum(['equal', 'reject']);
export type SpreadFallback = z.infer<typeof SpreadFallbackSchema>;

export const MeasureValidationSchema = z
  .strictObject({
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    integer: z.boolean().optional(),
  })
  .refine((v) => v.min === undefined || v.max === undefined || v.min <= v.max, {
    path: ['min'],
    message: 'min must not be greater than max',
  });
export type MeasureValidation = z.infer<typeof MeasureValidationSchema>;

/** D21/D22: this measure overrides a read-only baseline measure of the same cube. */
export const OverrideSchema = z.strictObject({
  /** Same cube and aggregation rules; not itself an override. */
  baselineMeasureId: IdSchema,
  /** D22: a reason is required for edits whose relative change reaches this percentage. */
  reasonRequiredAbovePct: z
    .number()
    .finite('must be a finite number')
    .positive('must be greater than 0')
    .optional(),
});
export type Override = z.infer<typeof OverrideSchema>;

export const NumberFormatSchema = z.strictObject({
  /** Also the stored precision used for rounding (D1d). Matches numeric(18,6). */
  decimals: z.number().int().min(0).max(6),
  thousandsSeparator: z.boolean(),
  prefix: z.string().optional(),
  suffix: z.string().optional(),
  negativeStyle: z.enum(['minus', 'parentheses']),
  nullDisplay: z.string().default('—'),
});
export type NumberFormat = z.infer<typeof NumberFormatSchema>;

function uniqueIndexIssues(
  values: readonly string[],
  path: (index: number) => (string | number)[],
  describe: string,
): { path: (string | number)[]; message: string }[] {
  const seen = new Set<string>();
  const issues: { path: (string | number)[]; message: string }[] = [];
  values.forEach((value, index) => {
    if (seen.has(value)) {
      issues.push({
        path: path(index),
        message: `${describe} "${value}" is listed more than once`,
      });
    }
    seen.add(value);
  });
  return issues;
}

/** Cross-field rules that need nothing but the measure itself. */
export function checkMeasureShape(
  measure: {
    id: string;
    aggregation: Aggregation;
    editable: boolean;
    override?: Override | undefined;
  },
  add: (path: (string | number)[], message: string) => void,
): void {
  const { aggregation } = measure;
  const rules = [aggregation.default, ...(aggregation.overrides ?? []).map((o) => o.rule)];

  if (rules.includes('weightedAverage') && !aggregation.weightMeasureId) {
    add(
      ['aggregation', 'weightMeasureId'],
      'weightMeasureId is required when any aggregation rule is weightedAverage',
    );
  }
  if (rules.includes('custom') && !aggregation.customAggregator) {
    add(
      ['aggregation', 'customAggregator'],
      'customAggregator is required when any aggregation rule is custom',
    );
  }
  if (measure.override !== undefined) {
    if (!measure.editable) {
      add(['editable'], 'an override measure must be editable');
    }
    if (measure.override.baselineMeasureId === measure.id) {
      add(['override', 'baselineMeasureId'], 'a measure cannot override itself');
    }
  }
  for (const issue of uniqueIndexIssues(
    (aggregation.overrides ?? []).map((o) => o.dimensionId),
    (i) => ['aggregation', 'overrides', i, 'dimensionId'],
    'dimension',
  )) {
    add(issue.path, issue.message);
  }
  for (const issue of uniqueIndexIssues(
    aggregation.order ?? [],
    (i) => ['aggregation', 'order', i],
    'dimension',
  )) {
    add(issue.path, issue.message);
  }
}

export const MeasureBaseSchema = z.strictObject({
  id: IdSchema,
  code: z.string().min(1, 'must not be empty'),
  name: z.string().min(1, 'must not be empty'),
  cubeId: IdSchema,
  displayOrder: z.number().int(),
  aggregation: AggregationSchema,
  editable: z.boolean(),
  /** Optional per-dimension restriction: dimensionId → editable level ids. */
  editableLevels: z.record(IdSchema, z.array(IdSchema)).optional(),
  spreadFallback: SpreadFallbackSchema,
  validation: MeasureValidationSchema.optional(),
  override: OverrideSchema.optional(),
  numberFormat: NumberFormatSchema,
});

export const MeasureDefinitionSchema = MeasureBaseSchema.superRefine((measure, ctx) => {
  checkMeasureShape(measure, (path, message) => ctx.addIssue({ code: 'custom', path, message }));
});
export type MeasureDefinition = z.infer<typeof MeasureDefinitionSchema>;

export interface MeasureCubeContext {
  cube: Pick<Cube, 'id' | 'dimensionIds'>;
  /** Id of the time dimension; it is implicit in every cube (D14). */
  timeDimensionId: string;
  /** Ids of all measures that belong to the cube, for weight lookup. */
  cubeMeasureIds: readonly string[];
  /**
   * The other measures of the cube, so that an `override` can be checked against its baseline
   * (D21). Without it the baseline is only checked to be in `cubeMeasureIds`.
   */
  cubeMeasures?: readonly Pick<
    MeasureDefinition,
    'id' | 'code' | 'aggregation' | 'editable' | 'override'
  >[];
}

export interface ValidationIssue {
  path: (string | number)[];
  message: string;
}

/**
 * Checks a measure against the cube it belongs to: overrides must reference
 * cube dimensions (or time), the order must cover each dimension exactly once,
 * and the weight measure must live in the same cube.
 */
export function validateMeasureAgainstCube(
  measure: MeasureDefinition,
  context: MeasureCubeContext,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (path: (string | number)[], message: string) => issues.push({ path, message });
  const { cube, timeDimensionId, cubeMeasureIds } = context;
  const allowed = [...cube.dimensionIds, timeDimensionId];

  if (measure.cubeId !== cube.id) {
    add(['cubeId'], `measure belongs to cube "${measure.cubeId}", not "${cube.id}"`);
  }
  (measure.aggregation.overrides ?? []).forEach((override, index) => {
    if (!allowed.includes(override.dimensionId)) {
      add(
        ['aggregation', 'overrides', index, 'dimensionId'],
        `dimension "${override.dimensionId}" is not a dimension of cube "${cube.id}"`,
      );
    }
  });

  const { order, weightMeasureId } = measure.aggregation;
  if (order) {
    order.forEach((dimensionId, index) => {
      if (!allowed.includes(dimensionId)) {
        add(
          ['aggregation', 'order', index],
          `dimension "${dimensionId}" is not a dimension of cube "${cube.id}"`,
        );
      }
    });
    for (const dimensionId of allowed) {
      if (!order.includes(dimensionId)) {
        add(['aggregation', 'order'], `order must include dimension "${dimensionId}"`);
      }
    }
  }
  if (weightMeasureId !== undefined) {
    if (weightMeasureId === measure.id) {
      add(['aggregation', 'weightMeasureId'], 'a measure cannot be its own weight');
    } else if (!cubeMeasureIds.includes(weightMeasureId)) {
      add(
        ['aggregation', 'weightMeasureId'],
        `weight measure "${weightMeasureId}" is not in cube "${cube.id}"`,
      );
    }
  }
  if (measure.override !== undefined) {
    const baselineId = measure.override.baselineMeasureId;
    const path = ['override', 'baselineMeasureId'];
    const baseline = context.cubeMeasures?.find((other) => other.id === baselineId);
    if (baselineId === measure.id) {
      // reported by the shape check
    } else if (!cubeMeasureIds.includes(baselineId)) {
      add(path, `baseline measure "${baselineId}" is not in cube "${cube.id}"`);
    } else if (baseline !== undefined) {
      if (baseline.editable) {
        add(path, `baseline measure ${baseline.code} must be read-only`);
      }
      if (baseline.override !== undefined) {
        add(path, `baseline measure ${baseline.code} is itself an override`);
      }
      if (!sameAggregation(baseline.aggregation, measure.aggregation)) {
        add(path, `baseline measure ${baseline.code} must have the same aggregation rules`);
      }
    }
    const overridden = context.cubeMeasures?.find(
      (other) => other.override?.baselineMeasureId === measure.id,
    );
    if (overridden !== undefined) {
      add(
        ['override'],
        `measure ${overridden.code} overrides this measure, so it cannot be an override itself`,
      );
    }
  }
  const editableLevels = measure.editableLevels ?? {};
  for (const dimensionId of Object.keys(editableLevels)) {
    if (!allowed.includes(dimensionId)) {
      add(
        ['editableLevels', dimensionId],
        `dimension "${dimensionId}" is not a dimension of cube "${cube.id}"`,
      );
    }
  }
  return issues;
}

/** Whether two measures aggregate the same way: rules, per-dimension rules, order, weight and registry key. */
function sameAggregation(left: Aggregation, right: Aggregation): boolean {
  const rulesOf = (aggregation: Aggregation): string =>
    JSON.stringify([
      aggregation.default,
      [...(aggregation.overrides ?? [])]
        .map((o) => [o.dimensionId, o.rule])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      aggregation.order ?? null,
      aggregation.weightMeasureId ?? null,
      aggregation.customAggregator ?? null,
    ]);
  return rulesOf(left) === rulesOf(right);
}

/**
 * Builds a schema that validates a measure and its cube relationships in one
 * pass, with path-specific issues.
 */
export function createMeasureDefinitionSchema(context: MeasureCubeContext) {
  return MeasureBaseSchema.superRefine((measure, ctx) => {
    checkMeasureShape(measure, (path, message) => ctx.addIssue({ code: 'custom', path, message }));
    for (const issue of validateMeasureAgainstCube(measure, context)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  });
}
