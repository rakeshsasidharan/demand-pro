import { z } from 'zod';
import { CellValueSchema, IdSchema } from '../primitives';
import { CellPathJsonSchema } from './attribute_history';

/**
 * `GET /cells/detail` (tech spec §8.3, UI spec §4.4): what a cell's override and hold tooltips
 * say beyond the `cellFlags` bits. The grid asks for it when a marked cell is hovered or focused,
 * never for every visible cell.
 */
export const AttributeCellDetailQuerySchema = z.strictObject({
  scenarioId: IdSchema,
  worksheetId: IdSchema,
  measureId: IdSchema,
  periodId: IdSchema,
  /** The row's path as JSON (`[]` is the All row). */
  path: CellPathJsonSchema,
});
export type AttributeCellDetailQuery = z.infer<typeof AttributeCellDetailQuerySchema>;

/** Who made the latest change of a kind in the cell's scope, and when. Either may be unknown. */
export const CellChangeStampSchema = z.strictObject({
  user: z.string().nullable(),
  at: z.string().nullable(),
  /** The override reason's name; overrides only. */
  reasonName: z.string().nullable().optional(),
});
export type CellChangeStamp = z.infer<typeof CellChangeStampSchema>;

export const AttributeCellDetailSchema = z.strictObject({
  /** Leaf cells (row and week) in the cell's scope. */
  leafCount: z.number().int().nonnegative(),
  overriddenCount: z.number().int().nonnegative(),
  heldCount: z.number().int().nonnegative(),
  /** The cell's value as shown. */
  value: CellValueSchema,
  /** The baseline measure's value for the same scope; only when some leaf is overridden. */
  baseline: CellValueSchema.optional(),
  /** The latest edit that left an override here; absent without overrides. */
  override: CellChangeStampSchema.optional(),
  /** The latest hold here; absent without holds. */
  hold: CellChangeStampSchema.optional(),
});
export type AttributeCellDetail = z.infer<typeof AttributeCellDetailSchema>;
