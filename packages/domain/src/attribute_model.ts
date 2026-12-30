import { z } from 'zod';
import { MeasureBaseSchema, checkMeasureShape } from './measure';
import { IdSchema } from './primitives';

/**
 * Attribute dimensions (tech spec D27, §4.2): a standard dimension has one main item and a set
 * of attributes, each with a list of values. A worksheet groups its rows by any attributes.
 */

/** Hard limits of the attribute model (tech spec §4.2, §4.3). */
export const MAX_ATTRIBUTES_PER_DIMENSION = 50;
export const MAX_WORKSHEET_ROW_ATTRIBUTES = 10;

/** The code and description of the blank value every attribute list has. */
export const BLANK_VALUE_CODE = '-';
/** The attribute code that is reserved for the main item (a main item attribute is never listed). */
export const MAIN_ITEM_ATTRIBUTE_CODE = '@main';

const NonEmpty = z.string().min(1, 'must not be empty');

/**
 * The code rule (D31): upper case, every run of characters other than A-Z and 0-9 becomes `-`,
 * and no leading or trailing `-`. "Altos Computing" becomes `ALTOS-COMPUTING`. A name with no
 * letter or digit gives the empty string; the caller chooses what to use then.
 */
export function codeFromName(name: string): string {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export const MainItemNameSchema = z.strictObject({
  /** Names the main item in row paths and row attributes. */
  attributeId: IdSchema,
  /** For example "Server Type". */
  name: NonEmpty,
});
export type MainItemName = z.infer<typeof MainItemNameSchema>;

export const AttributeSchema = z.strictObject({
  /** Unique across the model. */
  id: IdSchema,
  dimensionId: IdSchema,
  /** Never changes. */
  code: NonEmpty,
  name: NonEmpty,
});
export type Attribute = z.infer<typeof AttributeSchema>;

/** One entry of an attribute's value list. */
export const AttributeListValueSchema = z.strictObject({
  id: IdSchema,
  attributeId: IdSchema,
  /** Never changes; `-` is the blank value every list has. */
  code: NonEmpty,
  /** Editable; `-` for the blank value. */
  description: NonEmpty,
  sortOrder: z.number().int(),
});
export type AttributeListValue = z.infer<typeof AttributeListValueSchema>;

export const MainItemSchema = z.strictObject({
  id: IdSchema,
  dimensionId: IdSchema,
  code: NonEmpty,
  name: NonEmpty,
  sortOrder: z.number().int(),
  /** attributeId → valueId: exactly one per attribute of the dimension. */
  values: z.record(IdSchema, IdSchema),
});
export type MainItem = z.infer<typeof MainItemSchema>;

/** One step of a row's path: an attribute (or the main item, by its attribute id) and a value. */
export const PathStepSchema = z.strictObject({ attributeId: IdSchema, valueId: IdSchema });
export type PathStep = z.infer<typeof PathStepSchema>;
/** `[]` is the All row. */
export const RowPathSchema = z.array(PathStepSchema);
export type RowPath = z.infer<typeof RowPathSchema>;

/** A standard dimension in the attribute model. */
export const AttributeDimensionSchema = z.strictObject({
  id: IdSchema,
  code: NonEmpty,
  name: NonEmpty,
  kind: z.literal('standard'),
  mainItem: MainItemNameSchema,
  attributes: z
    .array(AttributeSchema)
    .max(
      MAX_ATTRIBUTES_PER_DIMENSION,
      `at most ${String(MAX_ATTRIBUTES_PER_DIMENSION)} attributes`,
    ),
});
export type AttributeDimension = z.infer<typeof AttributeDimensionSchema>;

/** A worksheet row attribute: an attribute of a dimension, or the dimension's main item. */
export const WorksheetRowSchema = z.strictObject({
  dimensionId: IdSchema,
  attributeId: IdSchema,
});
export type WorksheetRow = z.infer<typeof WorksheetRowSchema>;

export const AttributeWorksheetSchema = z
  .strictObject({
    id: IdSchema,
    name: NonEmpty,
    /** Nesting order (D28). */
    rows: z
      .array(WorksheetRowSchema)
      .min(1, 'at least one row attribute is required')
      .max(
        MAX_WORKSHEET_ROW_ATTRIBUTES,
        `at most ${String(MAX_WORKSHEET_ROW_ATTRIBUTES)} row attributes`,
      ),
    measureIds: z.array(IdSchema).min(1, 'at least one measure is required'),
    horizon: z.strictObject({ startPeriodId: IdSchema, endPeriodId: IdSchema }),
    /** `rowDepth` runs from 0 to the number of row attributes. */
    defaultView: z.strictObject({
      rowDepth: z.number().int().nonnegative(),
      timeDepth: z.number().int().nonnegative(),
    }),
    hideNonDimensionedMeasures: z.boolean(),
  })
  .superRefine((worksheet, ctx) => {
    const seen = new Set<string>();
    worksheet.rows.forEach((row, index) => {
      if (seen.has(row.attributeId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['rows', index, 'attributeId'],
          message: `attribute "${row.attributeId}" is listed more than once`,
        });
      }
      seen.add(row.attributeId);
    });
    if (worksheet.defaultView.rowDepth > worksheet.rows.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultView', 'rowDepth'],
        message: 'the row depth cannot exceed the number of row attributes',
      });
    }
    if (new Set<string>(worksheet.measureIds).size !== worksheet.measureIds.length) {
      ctx.addIssue({ code: 'custom', path: ['measureIds'], message: 'a measure is listed twice' });
    }
  });
export type AttributeWorksheet = z.infer<typeof AttributeWorksheetSchema>;

/** The `legacyScopes` entry for a former tree member: the row path it became (D31). */
export const LegacyScopeSchema = z.strictObject({
  memberId: IdSchema,
  dimensionId: IdSchema,
  path: RowPathSchema,
});
export type LegacyScope = z.infer<typeof LegacyScopeSchema>;

/** A measure in the attribute model: it is editable at every grouping, with no level restriction. */
export const AttributeMeasureSchema = MeasureBaseSchema.omit({ editableLevels: true }).superRefine(
  (measure, ctx) => {
    checkMeasureShape(measure, (path, message) => ctx.addIssue({ code: 'custom', path, message }));
  },
);
export type AttributeMeasure = z.infer<typeof AttributeMeasureSchema>;
