import { z } from 'zod';
import { MAX_QUERY_MEASURES, MAX_QUERY_PERIODS, MAX_QUERY_ROWS } from '../limits';
import { CellValueSchema, IdSchema, MemberSelectionSchema, VersionsSchema } from '../primitives';

export const CellQuerySchema = z.strictObject({
  scenarioId: IdSchema,
  worksheetId: IdSchema,
  rows: z
    .array(z.strictObject({ members: MemberSelectionSchema }))
    .max(MAX_QUERY_ROWS, `at most ${MAX_QUERY_ROWS} rows per query`),
  slicers: MemberSelectionSchema,
  measureIds: z
    .array(IdSchema)
    .max(MAX_QUERY_MEASURES, `at most ${MAX_QUERY_MEASURES} measures per query`),
  /** Any level of the time dimension. */
  periodIds: z
    .array(IdSchema)
    .max(MAX_QUERY_PERIODS, `at most ${MAX_QUERY_PERIODS} periods per query`),
});
export type CellQuery = z.infer<typeof CellQuerySchema>;

export const NotEditableReasonSchema = z.enum([
  'read_only_measure',
  'level_not_editable',
  'not_spreadable',
]);
export type NotEditableReason = z.infer<typeof NotEditableReasonSchema>;

export const CellMetaSchema = z.strictObject({
  editable: z.boolean(),
  reason: NotEditableReasonSchema.optional(),
  /** Row dimensions the measure ignores (D15). */
  nonDimensioned: z.array(IdSchema).optional(),
});
export type CellMeta = z.infer<typeof CellMetaSchema>;

export const CellQueryResultSchema = z.strictObject({
  versions: VersionsSchema,
  /** [row][measure][period] */
  values: z.array(z.array(z.array(CellValueSchema))),
  /** Per [row][measure]. */
  meta: z.array(z.array(CellMetaSchema)),
  /** Periods that are fully closed. */
  lockedPeriods: z.array(IdSchema),
  /**
   * [row][measure][period]. Bit 1: some leaf in scope is overridden, 2: every leaf is,
   * 4: some leaf is held, 8: every leaf is (D21, D23). 0 means none of these apply.
   */
  cellFlags: z.array(z.array(z.array(z.number().int().min(0).max(15)))),
});
export type CellQueryResult = z.infer<typeof CellQueryResultSchema>;
