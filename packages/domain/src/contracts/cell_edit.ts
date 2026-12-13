import { z } from 'zod';
import { MAX_EDITS_PER_REQUEST, MAX_NOTE_LENGTH } from '../limits';
import { CellValueSchema, IdSchema, MemberSelectionSchema, VersionsSchema } from '../primitives';

export const CellEditSchema = z.strictObject({
  /** Row + slicer members. */
  members: MemberSelectionSchema,
  measureId: IdSchema,
  periodId: IdSchema,
  /** null is only valid on a single leaf; the server enforces that. */
  value: CellValueSchema,
  expectedValue: CellValueSchema,
  /** D21: remove the overrides in scope so the baseline shows again; `value` is ignored. */
  clear: z.boolean().optional(),
  /** D22: the code of an active override reason. */
  reasonCode: z.string().min(1).max(64).optional(),
  /** D22: free text next to the reason. */
  note: z.string().max(MAX_NOTE_LENGTH, `at most ${MAX_NOTE_LENGTH} characters`).optional(),
});
export type CellEdit = z.infer<typeof CellEditSchema>;

export const CellEditRequestSchema = z.strictObject({
  scenarioId: IdSchema,
  worksheetId: IdSchema,
  /** Applied in order (D1e). */
  edits: z
    .array(CellEditSchema)
    .min(1, 'at least one edit is required')
    .max(MAX_EDITS_PER_REQUEST, `at most ${MAX_EDITS_PER_REQUEST} edits per request`),
  /** Optional dry run: validate and report without committing (spec §8.4 consumers). */
  dryRun: z.boolean().optional(),
  /** Where the batch came from, recorded in the audit trail. Default `ui`. */
  source: z.enum(['ui', 'paste']).optional(),
});
export type CellEditRequest = z.infer<typeof CellEditRequestSchema>;

export const EditMethodSchema = z.enum(['set', 'proportional', 'equal', 'clear']);
export type EditMethod = z.infer<typeof EditMethodSchema>;

export const EditRejectionReasonSchema = z.enum([
  'not_editable',
  'not_spreadable',
  'validation',
  'conflict',
  'no_basis',
  'locked_in_scope',
  'held_in_scope',
  'mixed_sign',
  'scope_too_large',
  'reason_required',
  'unknown_reason',
]);
export type EditRejectionReason = z.infer<typeof EditRejectionReasonSchema>;

const EditIndexSchema = z.number().int().nonnegative();

export const AppliedEditSchema = z.strictObject({
  index: EditIndexSchema,
  method: EditMethodSchema,
  leafCount: z.number().int().nonnegative(),
  /** Held leaves in scope that were left alone (D23). */
  heldCount: z.number().int().nonnegative(),
  resultingValue: CellValueSchema,
});
export type AppliedEdit = z.infer<typeof AppliedEditSchema>;

export const RejectedEditSchema = z.strictObject({
  index: EditIndexSchema,
  reason: EditRejectionReasonSchema,
  currentValue: CellValueSchema.optional(),
  message: z.string(),
});
export type RejectedEdit = z.infer<typeof RejectedEditSchema>;

export const CellEditResultSchema = z.strictObject({
  versions: VersionsSchema,
  applied: z.array(AppliedEditSchema),
  rejected: z.array(RejectedEditSchema),
});
export type CellEditResult = z.infer<typeof CellEditResultSchema>;
