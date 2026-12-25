import type { CsvSource } from './source';

/** The import Lambda stops after 15 minutes (tech spec §15.2); keep a margin for the cold start and report. */
export const LAMBDA_BUDGET_SECONDS = 13 * 60;
/** A deliberately low sustained rate, so a file that passes the pre-check finishes in time. */
export const LAMBDA_BYTES_PER_SECOND = 1024 * 1024;
export const LAMBDA_MAX_BYTES = LAMBDA_BUDGET_SECONDS * LAMBDA_BYTES_PER_SECOND;

/** Answers whether files fit the Lambda limit, so callers can say so before uploading or starting. */
export function checkImportSize(sources: readonly CsvSource[]): {
  fits: boolean;
  bytes: number;
  estimatedSeconds: number;
  maxBytes: number;
} {
  const bytes = sources.reduce((total, source) => total + source.bytes, 0);
  return {
    fits: bytes <= LAMBDA_MAX_BYTES,
    bytes,
    estimatedSeconds: Math.ceil(bytes / LAMBDA_BYTES_PER_SECOND),
    maxBytes: LAMBDA_MAX_BYTES,
  };
}
