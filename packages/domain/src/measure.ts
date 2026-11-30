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
function checkMeasureShape(
  measure: { aggregation: Aggregation },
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

const MeasureBaseSchema = z.strictObject({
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
