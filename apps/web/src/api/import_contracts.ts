import { z } from 'zod';

/** Body of `POST /admin/imports` (tech spec §8.1). */
export interface CreateImportBody {
  type: 'members' | 'intersections' | 'values' | 'holds';
  fileName: string;
  sizeBytes: number;
  /** Required for intersection and value imports. */
  cubeCode?: string;
}

export const UploadTargetSchema = z.object({
  importId: z.string().min(1),
  uploadUrl: z.string().min(1),
  expiresInSeconds: z.number().optional(),
  maxBytes: z.number().optional(),
});
export type UploadTarget = z.infer<typeof UploadTargetSchema>;

export const ImportIssueSchema = z.object({
  file: z.string(),
  row: z.number().int().nonnegative(),
  column: z.string().optional(),
  reason: z.string(),
});
export type ImportIssue = z.infer<typeof ImportIssueSchema>;

export const ImportReportSchema = z.object({
  type: z.enum(['members', 'intersections', 'values', 'holds']),
  ok: z.boolean(),
  issues: z.array(ImportIssueSchema),
  totalIssues: z.number().int().nonnegative(),
  truncated: z.boolean(),
  stats: z.record(z.string(), z.number()),
});
export type ImportReport = z.infer<typeof ImportReportSchema>;

/** `GET /admin/imports/:id`: status plus the validation report once the job has finished. */
export const ImportJobSchema = z.object({
  id: z.string(),
  type: z.enum(['members', 'intersections', 'values', 'holds']),
  status: z.enum(['pending', 'running', 'succeeded', 'failed']),
  fileName: z.string().nullable().optional(),
  report: ImportReportSchema.nullable(),
});
export type ImportJob = z.infer<typeof ImportJobSchema>;
