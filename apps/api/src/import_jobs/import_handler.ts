import type { S3Event } from 'aws-lambda';
import { IMPORTS_PREFIX } from './object_store';
/** What the handler needs of a runner: run the job and say whether it finished. */
export interface JobRunner {
  run(jobId: string): Promise<{ readonly kind: 'skipped' | 'finished' }>;
}

const JOB_KEY = /^imports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;

export interface ImportHandlerResult {
  readonly processed: number;
  readonly skipped: number;
}

/** The import job an `imports/<jobId>/<file>.csv` object belongs to, or undefined for other keys. */
export function jobIdFromKey(rawKey: string): string | undefined {
  // S3 event keys are URL-encoded, with `+` for spaces.
  let key: string;
  try {
    key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
  } catch {
    return undefined;
  }
  return key.startsWith(IMPORTS_PREFIX) ? JOB_KEY.exec(key)?.[1]?.toLowerCase() : undefined;
}

/**
 * Handles one S3 ObjectCreated notification: runs the import for each uploaded file. The job
 * row holds the authoritative object key, so the event only identifies the job. Repeat
 * deliveries are ignored because only one caller can claim a pending job.
 */
export async function handleImportEvent(
  event: S3Event,
  runner: JobRunner,
): Promise<ImportHandlerResult> {
  let processed = 0;
  let skipped = 0;
  for (const record of event.Records) {
    const jobId = jobIdFromKey(record.s3.object.key);
    if (jobId === undefined) {
      skipped += 1;
      continue;
    }
    const outcome = await runner.run(jobId);
    if (outcome.kind === 'finished') {
      processed += 1;
    } else {
      skipped += 1;
    }
  }
  return { processed, skipped };
}
