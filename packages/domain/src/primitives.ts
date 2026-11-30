import { z } from 'zod';

/** Identifier of any model object. Ids are opaque strings (bigint ids travel as strings). */
export const IdSchema = z.string().min(1, 'must not be empty');

/** ISO calendar date, for example 2026-03-01. */
export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be an ISO date (YYYY-MM-DD)')
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'must be a real calendar date');

/** Member attribute values are scalar and nullable. */
export const AttributeValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type AttributeValue = z.infer<typeof AttributeValueSchema>;

/** Versions are monotonically increasing integers (model_version, scenario_version). */
export const VersionSchema = z.number().int().nonnegative();

export const VersionsSchema = z.strictObject({
  model: VersionSchema,
  scenario: VersionSchema,
});
export type Versions = z.infer<typeof VersionsSchema>;

/** Member selection per dimension: dimensionId → memberId. */
export const MemberSelectionSchema = z.record(IdSchema, IdSchema);
export type MemberSelection = z.infer<typeof MemberSelectionSchema>;

/** A stored or aggregated cell value; null means no data (distinct from zero). */
export const CellValueSchema = z.number().finite().nullable();
export type CellValue = z.infer<typeof CellValueSchema>;
