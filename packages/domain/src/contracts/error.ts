import { z } from 'zod';

export const ErrorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.string().min(1),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

export interface ValidationIssueDetail {
  path: string;
  message: string;
}

/** Joins a Zod issue path into a readable location such as `edits[3].periodId`. */
export function formatIssuePath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const segment of path) {
    if (typeof segment === 'number') out += `[${segment}]`;
    else out += out === '' ? String(segment) : `.${String(segment)}`;
  }
  return out;
}

/** Converts a Zod error into the path-specific details of a validation error envelope. */
export function validationIssues(error: z.ZodError): ValidationIssueDetail[] {
  return error.issues.map((issue) => ({
    path: formatIssuePath(issue.path),
    message: issue.message,
  }));
}

export function createErrorEnvelope(
  code: string,
  message: string,
  details?: unknown,
): ErrorEnvelope {
  return { error: details === undefined ? { code, message } : { code, message, details } };
}

export function validationErrorEnvelope(error: z.ZodError): ErrorEnvelope {
  const issues = validationIssues(error);
  const first = issues[0];
  const message = first
    ? `Invalid request: ${first.path === '' ? '' : `${first.path}: `}${first.message}`
    : 'Invalid request';
  return createErrorEnvelope('validation_error', message, issues);
}
