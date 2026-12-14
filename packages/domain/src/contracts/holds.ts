import { z } from 'zod';
import { MAX_HOLD_CELLS } from '../limits';
import { IdSchema, MemberSelectionSchema, VersionsSchema } from '../primitives';

/** One cell whose open leaves are held or released (D23). */
export const HoldCellSchema = z.strictObject({
  /** Row + slicer members, as in a cell edit. */
  members: MemberSelectionSchema,
  measureId: IdSchema,
  periodId: IdSchema,
});
export type HoldCell = z.infer<typeof HoldCellSchema>;

/** `POST /holds` (tech spec §8.5): hold or release every open leaf under each cell. */
export const HoldRequestSchema = z.strictObject({
  scenarioId: IdSchema,
  worksheetId: IdSchema,
  cells: z
    .array(HoldCellSchema)
    .min(1, 'at least one cell is required')
    .max(MAX_HOLD_CELLS, `at most ${MAX_HOLD_CELLS} cells per request`),
  /** true holds the open leaves, false releases them. */
  held: z.boolean(),
});
export type HoldRequest = z.infer<typeof HoldRequestSchema>;

export const HoldResultSchema = z.strictObject({
  versions: VersionsSchema,
  results: z.array(
    z.strictObject({
      index: z.number().int().nonnegative(),
      /** Open leaves in the cell's scope: the ones the request addressed. */
      leafCount: z.number().int().nonnegative(),
    }),
  ),
});
export type HoldResult = z.infer<typeof HoldResultSchema>;
