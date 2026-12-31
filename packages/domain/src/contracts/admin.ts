import { z } from 'zod';
import { MAX_WORKSHEET_ROW_ATTRIBUTES, WorksheetRowSchema } from '../attribute_model';
import { MAX_DIMENSION_LEVELS } from '../limits';
import {
  AggregationSchema,
  MeasureValidationSchema,
  NumberFormatSchema,
  OverrideSchema,
  SpreadFallbackSchema,
} from '../measure';
import { AttributeValueSchema, IdSchema } from '../primitives';
import { TimeConfigurationSchema } from '../time_configuration';

/**
 * Request bodies of the admin (model administration) endpoints, tech spec §4.5 and §8.1.
 * Ids are the decimal strings the API uses for every bigint id.
 */

/** Longest intersection set one generate call may create. */
export const MAX_GENERATED_INTERSECTIONS = 1_000_000;

export const DbIdSchema = z.string().regex(/^[1-9]\d{0,17}$/, 'must be a numeric id');

const CodeSchema = z.string().trim().min(1, 'must not be empty').max(100, 'at most 100 characters');
const NameSchema = z.string().trim().min(1, 'must not be empty').max(200, 'at most 200 characters');

function atLeastOneField(value: Record<string, unknown>): boolean {
  return Object.values(value).some((field) => field !== undefined);
}
const AT_LEAST_ONE = { message: 'at least one field must be provided' };

/** Names that must be unique inside one list. */
function uniqueNames(names: readonly string[], ctx: z.RefinementCtx, field: string): void {
  const seen = new Set<string>();
  names.forEach((name, index) => {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: [field, index],
        message: `"${name}" is listed more than once`,
      });
    }
    seen.add(key);
  });
}

// --- Dimensions and levels -------------------------------------------------

export const CreateDimensionSchema = z
  .strictObject({
    code: CodeSchema,
    name: NameSchema,
    /** Level names top → leaf. The system root "All" is created automatically. */
    levels: z.array(NameSchema).min(1).max(MAX_DIMENSION_LEVELS),
  })
  .superRefine((body, ctx) => uniqueNames(body.levels, ctx, 'levels'));
export type CreateDimension = z.infer<typeof CreateDimensionSchema>;

export const UpdateDimensionSchema = z
  .strictObject({ code: CodeSchema.optional(), name: NameSchema.optional() })
  .refine(atLeastOneField, AT_LEAST_ONE);
export type UpdateDimension = z.infer<typeof UpdateDimensionSchema>;

export const CreateLevelSchema = z.strictObject({
  name: NameSchema,
  /** Zero-based depth. Omit to add the level below the current leaf level. */
  depth: z
    .number()
    .int()
    .min(0)
    .max(MAX_DIMENSION_LEVELS - 1)
    .optional(),
});
export type CreateLevel = z.infer<typeof CreateLevelSchema>;

export const UpdateLevelSchema = z.strictObject({ name: NameSchema });
export type UpdateLevel = z.infer<typeof UpdateLevelSchema>;

export const ReorderLevelsSchema = z
  .strictObject({
    /** Every level of the dimension, top to leaf, in the new order. */
    levelIds: z.array(DbIdSchema).min(1).max(MAX_DIMENSION_LEVELS),
  })
  .superRefine((body, ctx) => {
    const seen = new Set<string>();
    body.levelIds.forEach((id, index) => {
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['levelIds', index],
          message: `"${id}" is listed more than once`,
        });
      }
      seen.add(id);
    });
  });
export type ReorderLevels = z.infer<typeof ReorderLevelsSchema>;

// --- Members ----------------------------------------------------------------

const MemberAttributesSchema = z.record(z.string().min(1), AttributeValueSchema);

export const CreateMemberSchema = z.strictObject({
  code: CodeSchema,
  name: NameSchema,
  /** Omit to add the member under the root "All". */
  parentId: DbIdSchema.optional(),
  /** Omit to append after the siblings. */
  sortOrder: z.number().int().optional(),
  attributes: MemberAttributesSchema.optional(),
});
export type CreateMember = z.infer<typeof CreateMemberSchema>;

export const UpdateMemberSchema = z
  .strictObject({
    code: CodeSchema.optional(),
    name: NameSchema.optional(),
    /** Re-parent. The new parent must be at the same level as the old one. */
    parentId: DbIdSchema.optional(),
    sortOrder: z.number().int().optional(),
    /** `null` clears the attributes. */
    attributes: MemberAttributesSchema.nullable().optional(),
  })
  .refine(atLeastOneField, AT_LEAST_ONE);
export type UpdateMember = z.infer<typeof UpdateMemberSchema>;

export const ReorderMembersSchema = z
  .strictObject({
    parentId: DbIdSchema,
    /** Every child of the parent, in the new order. */
    memberIds: z.array(DbIdSchema).min(1),
  })
  .superRefine((body, ctx) => {
    const seen = new Set<string>();
    body.memberIds.forEach((id, index) => {
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['memberIds', index],
          message: `"${id}" is listed more than once`,
        });
      }
      seen.add(id);
    });
  });
export type ReorderMembers = z.infer<typeof ReorderMembersSchema>;

export const DeleteMemberQuerySchema = z.strictObject({
  /** Delete the member's descendants too. */
  cascade: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

// --- Time -------------------------------------------------------------------

export const UpdateTimeConfigurationSchema = TimeConfigurationSchema;
export type UpdateTimeConfiguration = z.infer<typeof UpdateTimeConfigurationSchema>;

// --- Cubes -------------------------------------------------------------------

function uniqueIds(ids: readonly string[], ctx: z.RefinementCtx, field: string): void {
  const seen = new Set<string>();
  ids.forEach((id, index) => {
    if (seen.has(id)) {
      ctx.addIssue({
        code: 'custom',
        path: [field, index],
        message: `"${id}" is listed more than once`,
      });
    }
    seen.add(id);
  });
}

export const CreateCubeSchema = z
  .strictObject({
    code: CodeSchema,
    name: NameSchema,
    /** Ordered, non-time dimensions. */
    dimensionIds: z.array(DbIdSchema).min(1, 'a cube needs at least one non-time dimension'),
  })
  .superRefine((body, ctx) => uniqueIds(body.dimensionIds, ctx, 'dimensionIds'));
export type CreateCube = z.infer<typeof CreateCubeSchema>;

export const UpdateCubeSchema = z
  .strictObject({
    code: CodeSchema.optional(),
    name: NameSchema.optional(),
    dimensionIds: z.array(DbIdSchema).min(1).optional(),
  })
  .superRefine((body, ctx) => {
    if (!atLeastOneField(body)) {
      ctx.addIssue({ code: 'custom', path: [], message: AT_LEAST_ONE.message });
    }
    if (body.dimensionIds !== undefined) {
      uniqueIds(body.dimensionIds, ctx, 'dimensionIds');
    }
  });
export type UpdateCube = z.infer<typeof UpdateCubeSchema>;

export const GenerateIntersectionsSchema = z.strictObject({
  /**
   * One list of members per cube dimension, in cube order. A non-leaf member stands for all
   * of its leaf descendants. Every combination of the resulting leaves is created.
   */
  selections: z.array(z.array(DbIdSchema).min(1, 'select at least one member').max(100_000)).min(1),
});
export type GenerateIntersections = z.infer<typeof GenerateIntersectionsSchema>;

// --- Measures ----------------------------------------------------------------

const MeasureFieldsShape = {
  code: CodeSchema,
  name: NameSchema,
  cubeId: DbIdSchema,
  displayOrder: z.number().int(),
  aggregation: AggregationSchema,
  editable: z.boolean(),
  /** Per dimension: the level ids at which the measure may be edited. */
  editableLevels: z.record(IdSchema, z.array(IdSchema)),
  spreadFallback: SpreadFallbackSchema,
  validation: MeasureValidationSchema,
  override: OverrideSchema,
  numberFormat: NumberFormatSchema,
};

export const CreateMeasureSchema = z.strictObject({
  code: MeasureFieldsShape.code,
  name: MeasureFieldsShape.name,
  cubeId: MeasureFieldsShape.cubeId,
  displayOrder: MeasureFieldsShape.displayOrder.optional(),
  aggregation: MeasureFieldsShape.aggregation,
  editable: MeasureFieldsShape.editable.optional(),
  editableLevels: MeasureFieldsShape.editableLevels.optional(),
  spreadFallback: MeasureFieldsShape.spreadFallback.optional(),
  validation: MeasureFieldsShape.validation.optional(),
  override: MeasureFieldsShape.override.optional(),
  numberFormat: MeasureFieldsShape.numberFormat,
});
export type CreateMeasure = z.infer<typeof CreateMeasureSchema>;

export const UpdateMeasureSchema = z
  .strictObject({
    code: MeasureFieldsShape.code.optional(),
    name: MeasureFieldsShape.name.optional(),
    cubeId: MeasureFieldsShape.cubeId.optional(),
    displayOrder: MeasureFieldsShape.displayOrder.optional(),
    aggregation: MeasureFieldsShape.aggregation.optional(),
    editable: MeasureFieldsShape.editable.optional(),
    /** `null` removes the restriction. */
    editableLevels: MeasureFieldsShape.editableLevels.nullable().optional(),
    spreadFallback: MeasureFieldsShape.spreadFallback.optional(),
    /** `null` removes the validation. */
    validation: MeasureFieldsShape.validation.nullable().optional(),
    /** `null` turns the override off. */
    override: MeasureFieldsShape.override.nullable().optional(),
    numberFormat: MeasureFieldsShape.numberFormat.optional(),
  })
  .refine(atLeastOneField, AT_LEAST_ONE);
export type UpdateMeasure = z.infer<typeof UpdateMeasureSchema>;

/**
 * A measure on a model in the attribute format (D28): it is editable at every grouping, so it
 * has no editable levels.
 */
export const CreateAttributeMeasureSchema = CreateMeasureSchema.omit({ editableLevels: true });
export type CreateAttributeMeasure = z.infer<typeof CreateAttributeMeasureSchema>;

export const UpdateAttributeMeasureSchema = z
  .strictObject({
    code: MeasureFieldsShape.code.optional(),
    name: MeasureFieldsShape.name.optional(),
    cubeId: MeasureFieldsShape.cubeId.optional(),
    displayOrder: MeasureFieldsShape.displayOrder.optional(),
    aggregation: MeasureFieldsShape.aggregation.optional(),
    editable: MeasureFieldsShape.editable.optional(),
    spreadFallback: MeasureFieldsShape.spreadFallback.optional(),
    /** `null` removes the validation. */
    validation: MeasureFieldsShape.validation.nullable().optional(),
    /** `null` turns the override off. */
    override: MeasureFieldsShape.override.nullable().optional(),
    numberFormat: MeasureFieldsShape.numberFormat.optional(),
  })
  .refine(atLeastOneField, AT_LEAST_ONE);
export type UpdateAttributeMeasure = z.infer<typeof UpdateAttributeMeasureSchema>;

// --- Worksheets --------------------------------------------------------------

const WorksheetFieldsShape = {
  name: NameSchema,
  rowDimensionIds: z.array(DbIdSchema).min(1, 'at least one row dimension is required'),
  slicerDimensionIds: z.array(DbIdSchema),
  measureIds: z.array(DbIdSchema).min(1, 'at least one measure is required'),
  horizon: z.strictObject({ startPeriodId: DbIdSchema, endPeriodId: DbIdSchema }),
  defaultView: z.strictObject({
    rowDepths: z.record(IdSchema, z.number().int().nonnegative()),
    timeDepth: z.number().int().nonnegative(),
  }),
  hideNonDimensionedMeasures: z.boolean(),
};

export const CreateWorksheetSchema = z.strictObject({
  name: WorksheetFieldsShape.name,
  rowDimensionIds: WorksheetFieldsShape.rowDimensionIds,
  slicerDimensionIds: WorksheetFieldsShape.slicerDimensionIds.optional(),
  measureIds: WorksheetFieldsShape.measureIds,
  horizon: WorksheetFieldsShape.horizon,
  defaultView: WorksheetFieldsShape.defaultView,
  hideNonDimensionedMeasures: WorksheetFieldsShape.hideNonDimensionedMeasures.optional(),
});
export type CreateWorksheet = z.infer<typeof CreateWorksheetSchema>;

export const UpdateWorksheetSchema = z
  .strictObject({
    name: WorksheetFieldsShape.name.optional(),
    rowDimensionIds: WorksheetFieldsShape.rowDimensionIds.optional(),
    slicerDimensionIds: WorksheetFieldsShape.slicerDimensionIds.optional(),
    measureIds: WorksheetFieldsShape.measureIds.optional(),
    horizon: WorksheetFieldsShape.horizon.optional(),
    defaultView: WorksheetFieldsShape.defaultView.optional(),
    hideNonDimensionedMeasures: WorksheetFieldsShape.hideNonDimensionedMeasures.optional(),
  })
  .refine(atLeastOneField, AT_LEAST_ONE);
export type UpdateWorksheet = z.infer<typeof UpdateWorksheetSchema>;

/**
 * A worksheet on a model in the attribute format (D28): `rows` lists its row attributes in
 * nesting order, each an attribute of one of its cubes' dimensions or that dimension's main
 * item, and one row depth replaces the depth per dimension (D4).
 */
const AttributeWorksheetFieldsShape = {
  name: NameSchema,
  rows: z
    .array(WorksheetRowSchema)
    .min(1, 'at least one row attribute is required')
    .max(
      MAX_WORKSHEET_ROW_ATTRIBUTES,
      `at most ${String(MAX_WORKSHEET_ROW_ATTRIBUTES)} row attributes`,
    ),
  measureIds: WorksheetFieldsShape.measureIds,
  horizon: WorksheetFieldsShape.horizon,
  defaultView: z.strictObject({
    rowDepth: z.number().int().nonnegative(),
    timeDepth: z.number().int().nonnegative(),
  }),
  hideNonDimensionedMeasures: WorksheetFieldsShape.hideNonDimensionedMeasures,
};

export const CreateAttributeWorksheetSchema = z.strictObject({
  name: AttributeWorksheetFieldsShape.name,
  rows: AttributeWorksheetFieldsShape.rows,
  measureIds: AttributeWorksheetFieldsShape.measureIds,
  horizon: AttributeWorksheetFieldsShape.horizon,
  defaultView: AttributeWorksheetFieldsShape.defaultView,
  hideNonDimensionedMeasures: AttributeWorksheetFieldsShape.hideNonDimensionedMeasures.optional(),
});
export type CreateAttributeWorksheet = z.infer<typeof CreateAttributeWorksheetSchema>;

export const UpdateAttributeWorksheetSchema = z
  .strictObject({
    name: AttributeWorksheetFieldsShape.name.optional(),
    rows: AttributeWorksheetFieldsShape.rows.optional(),
    measureIds: AttributeWorksheetFieldsShape.measureIds.optional(),
    horizon: AttributeWorksheetFieldsShape.horizon.optional(),
    defaultView: AttributeWorksheetFieldsShape.defaultView.optional(),
    hideNonDimensionedMeasures: AttributeWorksheetFieldsShape.hideNonDimensionedMeasures.optional(),
  })
  .refine(atLeastOneField, AT_LEAST_ONE);
export type UpdateAttributeWorksheet = z.infer<typeof UpdateAttributeWorksheetSchema>;

// --- Scenarios ---------------------------------------------------------------

export const CreateScenarioSchema = z.strictObject({ code: CodeSchema, name: NameSchema });
export type CreateScenario = z.infer<typeof CreateScenarioSchema>;

export const UpdateScenarioSchema = z
  .strictObject({
    code: CodeSchema.optional(),
    name: NameSchema.optional(),
    /** Only `true` is accepted: the default moves to this scenario. */
    isDefault: z.literal(true).optional(),
    /** `archived` hides the scenario from the selector; values are kept. */
    status: z.enum(['active', 'archived']).optional(),
  })
  .refine(atLeastOneField, AT_LEAST_ONE);
export type UpdateScenario = z.infer<typeof UpdateScenarioSchema>;

export const CopyScenarioSchema = z.strictObject({ code: CodeSchema, name: NameSchema });
export type CopyScenario = z.infer<typeof CopyScenarioSchema>;

// --- Responses ---------------------------------------------------------------

/** One blocking item of a `model_constraint` conflict, for example "measure X has 12,400 values". */
export const BlockingDataSchema = z.strictObject({
  kind: z.string().min(1),
  id: z.string().optional(),
  code: z.string().optional(),
  count: z.number().int().nonnegative(),
  description: z.string().min(1),
});
export type BlockingData = z.infer<typeof BlockingDataSchema>;

export const ModelConstraintDetailsSchema = z.strictObject({
  blocking: z.array(BlockingDataSchema),
});
export type ModelConstraintDetails = z.infer<typeof ModelConstraintDetailsSchema>;
