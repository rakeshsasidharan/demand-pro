import { z } from 'zod';
import { IdSchema } from '../primitives';

/**
 * The admin and read contracts of attribute dimensions (tech spec §4.5, §8.1, §8.2): attributes,
 * main items and the dimension's main item name. Codes never change (D16), so no update schema
 * has a code.
 */
const NonEmpty = z.string().trim().min(1, 'must not be empty');

export const CreateAttributeDimensionSchema = z.strictObject({
  code: NonEmpty,
  name: NonEmpty,
  /** The main item's name, for example "Server Type". */
  mainItemName: NonEmpty,
});
export type CreateAttributeDimension = z.infer<typeof CreateAttributeDimensionSchema>;

export const UpdateAttributeDimensionSchema = z
  .strictObject({ name: NonEmpty.optional(), mainItemName: NonEmpty.optional() })
  .refine((value) => Object.keys(value).length > 0, 'at least one field is required');
export type UpdateAttributeDimension = z.infer<typeof UpdateAttributeDimensionSchema>;

export const CreateAttributeSchema = z.strictObject({ code: NonEmpty, name: NonEmpty });
export type CreateAttribute = z.infer<typeof CreateAttributeSchema>;

export const UpdateAttributeSchema = z.strictObject({ name: NonEmpty });
export type UpdateAttribute = z.infer<typeof UpdateAttributeSchema>;

/**
 * One entry of an attribute's value list (D27): a code that never changes (D16) and a
 * description. A new value without a description is described by its code, as the import does.
 */
export const CreateAttributeValueSchema = z.strictObject({
  code: NonEmpty.max(100, 'at most 100 characters'),
  description: NonEmpty.max(200, 'at most 200 characters').optional(),
});
export type CreateAttributeValue = z.infer<typeof CreateAttributeValueSchema>;

export const UpdateAttributeValueSchema = z.strictObject({
  description: NonEmpty.max(200, 'at most 200 characters'),
});
export type UpdateAttributeValue = z.infer<typeof UpdateAttributeValueSchema>;

/** A value of an attribute's list as the admin API answers it. */
export const AttributeValueViewSchema = z.strictObject({
  id: IdSchema,
  code: z.string(),
  description: z.string(),
  sortOrder: z.number().int(),
});
export type AttributeValueView = z.infer<typeof AttributeValueViewSchema>;

/** `values`: attribute id → value id, each from that attribute's list (D29); the rest are `-`. */
const ValuesSchema = z.record(IdSchema, IdSchema);

export const CreateMainItemSchema = z.strictObject({
  code: NonEmpty,
  name: NonEmpty,
  values: ValuesSchema.optional(),
});
export type CreateMainItem = z.infer<typeof CreateMainItemSchema>;

export const UpdateMainItemSchema = z
  .strictObject({ name: NonEmpty.optional(), values: ValuesSchema.optional() })
  .refine((value) => Object.keys(value).length > 0, 'at least one field is required');
export type UpdateMainItem = z.infer<typeof UpdateMainItemSchema>;

/** A standard dimension as the admin API answers it. */
export const AttributeDimensionViewSchema = z.strictObject({
  id: IdSchema,
  code: z.string(),
  name: z.string(),
  mainItem: z.strictObject({ attributeId: IdSchema, name: z.string() }),
  attributes: z.array(z.strictObject({ id: IdSchema, code: z.string(), name: z.string() })),
});
export type AttributeDimensionView = z.infer<typeof AttributeDimensionViewSchema>;

export const MainItemViewSchema = z.strictObject({
  id: IdSchema,
  code: z.string(),
  name: z.string(),
  values: ValuesSchema,
});
export type MainItemView = z.infer<typeof MainItemViewSchema>;

const ParallelValues = z.strictObject({
  ids: z.array(IdSchema),
  codes: z.array(z.string()),
  descriptions: z.array(z.string()),
  sortOrder: z.array(z.number().int()),
});

/**
 * `GET /dimensions/:id/members` for a standard dimension (§8.2): main items as parallel arrays,
 * and per attribute a `valueIndex` (`Int32Array`, base64) with the attribute's value list.
 */
export const AttributeMembersPayloadSchema = z
  .strictObject({
    dimensionId: IdSchema,
    mainItem: z.strictObject({ attributeId: IdSchema, name: z.string() }),
    ids: z.array(IdSchema),
    codes: z.array(z.string()),
    names: z.array(z.string()),
    sortOrder: z.array(z.number().int()),
    attributes: z.array(
      z.strictObject({
        id: IdSchema,
        code: z.string(),
        name: z.string(),
        valueIndex: z.string(),
        values: ParallelValues,
      }),
    ),
  })
  .superRefine((payload, ctx) => {
    const count = payload.ids.length;
    for (const column of ['codes', 'names', 'sortOrder'] as const) {
      if (payload[column].length !== count) {
        ctx.addIssue({
          code: 'custom',
          path: [column],
          message: `must have ${String(count)} entries to match ids`,
        });
      }
    }
  });
export type AttributeMembersPayload = z.infer<typeof AttributeMembersPayloadSchema>;
