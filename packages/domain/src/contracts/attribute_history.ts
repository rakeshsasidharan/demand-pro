import { z } from 'zod';
import { MAX_NOTE_LENGTH } from '../limits';
import { CellValueSchema, IdSchema } from '../primitives';
import { CellPathSchema } from './attribute_cells';
import { EditMethodSchema } from './cell_edit';
import { MAX_HISTORY_LIMIT } from './override_reasons';

/**
 * `GET /cells/history` on attribute dimensions (tech spec D30, §8.5). A row's history lists every
 * edit that changed a cell in its scope, on whatever grouping it was made, with the whole edit
 * and this row's share of it.
 */

/** The most audit rows one history page reads before it answers with a cursor (§8.5). */
export const HISTORY_SCAN_LIMIT = 500;

/** A row path sent as JSON in a query string (`[]` is the All row). */
export const CellPathJsonSchema = z
  .string()
  .default('[]')
  .transform((text, ctx) => {
    try {
      return CellPathSchema.parse(JSON.parse(text));
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'path must be a JSON array of { attributeId, valueId } steps',
      });
      return z.NEVER;
    }
  });

export const AttributeHistoryQuerySchema = z.strictObject({
  scenarioId: IdSchema,
  measureId: IdSchema,
  periodId: IdSchema,
  /** The row's path as JSON (`[]` is the All row). */
  path: CellPathJsonSchema,
  limit: z.coerce.number().int().min(1).max(MAX_HISTORY_LIMIT).default(MAX_HISTORY_LIMIT),
  /** The `next` of the previous page. */
  cursor: z.string().min(1).optional(),
});
export type AttributeHistoryQuery = z.infer<typeof AttributeHistoryQuerySchema>;

/** One step of the path an edit was made on, with the names a person reads. */
export const HistoryScopeStepSchema = z.strictObject({
  attributeId: IdSchema,
  valueId: IdSchema,
  /** The attribute's name, or the main item's name ("Server Type"). */
  attributeName: z.string(),
  /** The value's description, or the main item's name. */
  label: z.string(),
});
export type HistoryScopeStep = z.infer<typeof HistoryScopeStepSchema>;

/**
 * The row and period an edit was made on. `path` is empty for the All row; `legacy` marks a row
 * written before the conversion (§4.6), whose path came from `legacyScopes`.
 */
export const HistoryScopeSchema = z.strictObject({
  path: z.array(HistoryScopeStepSchema),
  periodId: IdSchema.nullable(),
  periodName: z.string().nullable(),
  legacy: z.boolean().optional(),
});
export type HistoryScope = z.infer<typeof HistoryScopeSchema>;

/**
 * This row's part of an edit (D30): the change over the changed cells in the row's scope for a
 * `sum` measure (nulls as 0; null when every one of them was null before and after), otherwise
 * the number of the row's cells the edit changed.
 */
export const HistoryShareSchema = z.union([
  z.strictObject({ change: CellValueSchema, changedCells: z.number().int().positive() }),
  z.strictObject({ changedCells: z.number().int().positive() }),
]);
export type HistoryShare = z.infer<typeof HistoryShareSchema>;

export const AttributeHistoryEntrySchema = z.strictObject({
  at: z.string(),
  user: z.string().nullable(),
  method: z.union([EditMethodSchema, z.enum(['hold', 'release'])]),
  oldAggregate: CellValueSchema,
  newAggregate: CellValueSchema,
  leafCount: z.number().int().nonnegative(),
  reasonCode: z.string().nullable(),
  reasonName: z.string().nullable(),
  note: z.string().max(MAX_NOTE_LENGTH).nullable(),
  scope: HistoryScopeSchema,
  /** True when the edit was made on exactly this row and period. */
  sameCell: z.boolean(),
  /** Absent when the edit has no change summary (rows before the conversion, holds). */
  share: HistoryShareSchema.optional(),
});
export type AttributeHistoryEntry = z.infer<typeof AttributeHistoryEntrySchema>;

/**
 * Newest first. `next` is present when the page stopped early (it read `HISTORY_SCAN_LIMIT` audit
 * rows, or reached `limit` entries) and more rows remain; pass it as `cursor`. History trails a
 * commit by about a second (§8.5).
 */
export const AttributeHistoryResultSchema = z.strictObject({
  entries: z.array(AttributeHistoryEntrySchema),
  next: z.string().optional(),
});
export type AttributeHistoryResult = z.infer<typeof AttributeHistoryResultSchema>;

/** Paths compare as sets: the same values in any order are the same row (§8.3). */
export function canonicalPath<T extends { attributeId: string }>(path: readonly T[]): T[] {
  return [...path].sort((a, b) =>
    a.attributeId < b.attributeId ? -1 : a.attributeId > b.attributeId ? 1 : 0,
  );
}
