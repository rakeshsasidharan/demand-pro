import { z } from 'zod';

/** The import types of tech spec §5; `items` is the main items file of an attribute dimension. */
export const IMPORT_TYPES = ['members', 'items', 'intersections', 'values', 'holds'] as const;
export type ImportType = (typeof IMPORT_TYPES)[number];

/** Body of `POST /admin/imports` (tech spec §8.1). */
export interface CreateImportBody {
  type: ImportType;
  fileName: string;
  sizeBytes: number;
  /** Required for intersection and value imports. */
  cubeCode?: string;
  /** Required for a main items file (`items`, tech spec §5): the dimension it fills. */
  dimensionCode?: string;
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
  /** An attribute value file is imported directly, not as a job, and reports as `attribute_values`. */
  type: z.enum([...IMPORT_TYPES, 'attribute_values']),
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
  type: z.enum(IMPORT_TYPES),
  status: z.enum(['pending', 'running', 'succeeded', 'failed']),
  fileName: z.string().nullable().optional(),
  report: ImportReportSchema.nullable(),
});
export type ImportJob = z.infer<typeof ImportJobSchema>;
