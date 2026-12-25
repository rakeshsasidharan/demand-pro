import { z } from 'zod';
import { MAX_NOTE_LENGTH } from '../limits';
import { CellValueSchema, IdSchema, MemberSelectionSchema } from '../primitives';
import { EditMethodSchema } from './cell_edit';

/** Admin-managed reason codes for overrides (D22). Codes are deactivated, never deleted. */
export const OverrideReasonSchema = z.strictObject({
  id: IdSchema,
  code: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  active: z.boolean(),
  sortOrder: z.number().int(),
});
export type OverrideReason = z.infer<typeof OverrideReasonSchema>;

const ReasonCodeSchema = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .max(64, 'at most 64 characters')
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'use letters, digits, dots, dashes and underscores');
const ReasonNameSchema = z.string().trim().min(1, 'must not be empty').max(200);

export const CreateOverrideReasonSchema = z.strictObject({
  code: ReasonCodeSchema,
  name: ReasonNameSchema,
  active: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});
export type CreateOverrideReason = z.infer<typeof CreateOverrideReasonSchema>;

/** The code is fixed once created: old audit rows refer to it. */
export const UpdateOverrideReasonSchema = z
  .strictObject({
    name: ReasonNameSchema.optional(),
    active: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'provide at least one field to change');
export type UpdateOverrideReason = z.infer<typeof UpdateOverrideReasonSchema>;

/** Maximum rows of one history answer (tech spec §8.5). */
export const MAX_HISTORY_LIMIT = 100;

/** `GET /cells/history` query string; `members` is a JSON object (row and slicer members). */
export const CellHistoryQuerySchema = z.strictObject({
  scenarioId: IdSchema,
  measureId: IdSchema,
  periodId: IdSchema,
  members: z
    .string()
    .default('{}')
    .transform((text, ctx) => {
      try {
        return MemberSelectionSchema.parse(JSON.parse(text));
      } catch {
        ctx.addIssue({ code: 'custom', message: 'members must be a JSON object of member ids' });
        return z.NEVER;
      }
    }),
  limit: z.coerce.number().int().min(1).max(MAX_HISTORY_LIMIT).default(MAX_HISTORY_LIMIT),
});
export type CellHistoryQuery = z.infer<typeof CellHistoryQuerySchema>;

export const CellHistoryEntrySchema = z.strictObject({
  at: z.string(),
  user: z.string().nullable(),
  method: z.union([EditMethodSchema, z.enum(['hold', 'release'])]),
  oldAggregate: CellValueSchema,
  newAggregate: CellValueSchema,
  leafCount: z.number().int().nonnegative(),
  reasonCode: z.string().nullable(),
  reasonName: z.string().nullable(),
  note: z.string().max(MAX_NOTE_LENGTH).nullable(),
  scope: z.record(z.string(), z.unknown()),
});
export type CellHistoryEntry = z.infer<typeof CellHistoryEntrySchema>;

/**
 * The history is projected from the log by a stream consumer, so it trails a commit by about a
 * second (design §5.6): an edit that was just acknowledged may not be listed yet. The log itself
 * is the complete audit trail.
 */
export const CellHistoryResultSchema = z.strictObject({
  entries: z.array(CellHistoryEntrySchema),
});
export type CellHistoryResult = z.infer<typeof CellHistoryResultSchema>;
