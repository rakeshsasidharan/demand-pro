import { z } from 'zod';
import {
  MAX_EDITS_PER_REQUEST,
  MAX_HOLD_CELLS,
  MAX_NOTE_LENGTH,
  MAX_QUERY_MEASURES,
  MAX_QUERY_PERIODS,
  MAX_QUERY_ROWS,
} from '../limits';
import { MAX_WORKSHEET_ROW_ATTRIBUTES, RowPathSchema } from '../attribute_model';
import { CellValueSchema, IdSchema, VersionsSchema } from '../primitives';

/**
 * The cell API on attribute dimensions (tech spec D28, §8.3 to §8.5): a row is a **row path**,
 * the attributes (and main items) it is grouped by with one value each. Slicers are gone, and so
 * is `level_not_editable`: an editable measure is editable at every grouping.
 */

/** A row path: at most one step per row attribute of a worksheet. */
export const CellPathSchema = RowPathSchema.max(
  MAX_WORKSHEET_ROW_ATTRIBUTES,
  `at most ${String(MAX_WORKSHEET_ROW_ATTRIBUTES)} steps in a path`,
);

/** The error code of a path that names an attribute or value the model does not have. */
export const INVALID_PATH_CODE = 'invalid_path';

export const AttributeCellQuerySchema = z.strictObject({
  scenarioId: IdSchema,
  worksheetId: IdSchema,
  rows: z
    .array(z.strictObject({ path: CellPathSchema }))
    .max(MAX_QUERY_ROWS, `at most ${String(MAX_QUERY_ROWS)} rows per query`),
  measureIds: z
    .array(IdSchema)
    .max(MAX_QUERY_MEASURES, `at most ${String(MAX_QUERY_MEASURES)} measures per query`),
  /** Any level of the time dimension. */
  periodIds: z
    .array(IdSchema)
    .max(MAX_QUERY_PERIODS, `at most ${String(MAX_QUERY_PERIODS)} periods per query`),
});
export type AttributeCellQuery = z.infer<typeof AttributeCellQuerySchema>;

export const AttributeNotEditableReasonSchema = z.enum(['read_only_measure', 'not_spreadable']);
export type AttributeNotEditableReason = z.infer<typeof AttributeNotEditableReasonSchema>;

export const AttributeCellMetaSchema = z.strictObject({
  editable: z.boolean(),
  reason: AttributeNotEditableReasonSchema.optional(),
  /** Row dimensions the measure ignores (D15): its cube lacks them. */
  nonDimensioned: z.array(IdSchema).optional(),
});
export type AttributeCellMeta = z.infer<typeof AttributeCellMetaSchema>;

/** The answer of `POST /cells/query` on row paths; `[row][measure][period]` like the tree one. */
export const AttributeCellQueryResultSchema = z.strictObject({
  versions: VersionsSchema,
  values: z.array(z.array(z.array(CellValueSchema))),
  /** Per [row][measure]. */
  meta: z.array(z.array(AttributeCellMetaSchema)),
  /** Periods that are fully closed. */
  lockedPeriods: z.array(IdSchema),
  /** Bit 1: some leaf in scope is overridden, 2: every leaf is, 4: some is held, 8: all are. */
  cellFlags: z.array(z.array(z.array(z.number().int().min(0).max(15)))),
});
export type AttributeCellQueryResult = z.infer<typeof AttributeCellQueryResultSchema>;

export const AttributeCellEditSchema = z.strictObject({
  path: CellPathSchema,
  measureId: IdSchema,
  periodId: IdSchema,
  /** null is only valid on a single leaf; the server enforces that. */
  value: CellValueSchema,
  expectedValue: CellValueSchema,
  /** D21: remove the overrides in scope so the baseline shows again; `value` is ignored. */
  clear: z.boolean().optional(),
  reasonCode: z.string().min(1).max(64).optional(),
  note: z
    .string()
    .max(MAX_NOTE_LENGTH, `at most ${String(MAX_NOTE_LENGTH)} characters`)
    .optional(),
});
export type AttributeCellEdit = z.infer<typeof AttributeCellEditSchema>;

export const AttributeCellEditRequestSchema = z.strictObject({
  scenarioId: IdSchema,
  worksheetId: IdSchema,
  /** Applied in order (D1e). */
  edits: z
    .array(AttributeCellEditSchema)
    .min(1, 'at least one edit is required')
    .max(MAX_EDITS_PER_REQUEST, `at most ${String(MAX_EDITS_PER_REQUEST)} edits per request`),
  dryRun: z.boolean().optional(),
  source: z.enum(['ui', 'paste']).optional(),
});
export type AttributeCellEditRequest = z.infer<typeof AttributeCellEditRequestSchema>;

export const AttributeHoldCellSchema = z.strictObject({
  path: CellPathSchema,
  measureId: IdSchema,
  periodId: IdSchema,
});
export type AttributeHoldCell = z.infer<typeof AttributeHoldCellSchema>;

export const AttributeHoldRequestSchema = z.strictObject({
  scenarioId: IdSchema,
  worksheetId: IdSchema,
  cells: z
    .array(AttributeHoldCellSchema)
    .min(1, 'at least one cell is required')
    .max(MAX_HOLD_CELLS, `at most ${String(MAX_HOLD_CELLS)} cells per request`),
  /** true holds the open leaves, false releases them. */
  held: z.boolean(),
});
export type AttributeHoldRequest = z.infer<typeof AttributeHoldRequestSchema>;
