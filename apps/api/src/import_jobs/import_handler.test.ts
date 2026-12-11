import type { S3Event } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { handleImportEvent, jobIdFromKey } from './import_handler';
import type { ImportRunner } from './import_runner';

const ID = '3f2b8c1e-9d4a-4b6e-8a1f-0c7d5e2a9b13';

function event(...keys: string[]): S3Event {
  return {
    Records: keys.map((key) => ({ s3: { object: { key } } })),
  } as unknown as S3Event;
}

describe('jobIdFromKey', () => {
  it('reads the job id from imports/<jobId>/<file>', () => {
    expect(jobIdFromKey(`imports/${ID}/values.csv`)).toBe(ID);
    expect(jobIdFromKey(`imports/${ID.toUpperCase()}/values.csv`)).toBe(ID);
  });

  it('decodes URL-encoded keys, including + for spaces', () => {
    expect(jobIdFromKey(`imports/${ID}/values+demand%20q1.csv`)).toBe(ID);
  });

  it('ignores keys outside imports/ or without a job id', () => {
    expect(jobIdFromKey(`snapshots/${ID}/values.csv`)).toBeUndefined();
    expect(jobIdFromKey('imports/not-a-job/values.csv')).toBeUndefined();
    expect(jobIdFromKey(`imports/${ID}`)).toBeUndefined();
    expect(jobIdFromKey('imports/%E0%A4%A/x.csv')).toBeUndefined();
  });
});

describe('handleImportEvent', () => {
  it('runs each uploaded file and counts skipped records', async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'finished' })
      .mockResolvedValueOnce({ kind: 'skipped', reason: 'already_started' });
    const runner = { run } as unknown as ImportRunner;
    const result = await handleImportEvent(
      event(
        `imports/${ID}/a.csv`,
        `imports/${ID.replace('3f2b', '4f2b')}/b.csv`,
        'imports/stray.csv',
      ),
      runner,
    );
    expect(result).toEqual({ processed: 1, skipped: 2 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenNthCalledWith(1, ID);
  });
});
