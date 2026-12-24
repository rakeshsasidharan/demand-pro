import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestTable, type TestTable } from '../event_log/test_dynamo';
import type { ImportReport } from '../import';
import { DynamoImportJobStore } from './dynamo_job_store';
import type { ImportJobStore } from './job_store';
import { MemoryImportJobStore } from './memory_job_store';

/**
 * The `ImportJobStore` contract, run against the in-memory reference and against DynamoDB Local.
 * The DynamoDB half skips when no DynamoDB Local is reachable (no Docker and no
 * DEMANDPRO_TEST_DYNAMODB_URL), as the log store contract does.
 */

let table: TestTable | undefined;
let clock = 1_000_000;
let sequence = 0;

beforeAll(async () => {
  table = await createTestTable();
}, 120_000);

afterAll(async () => {
  await table?.stop();
});

interface Subject {
  readonly name: string;
  create(): ImportJobStore | undefined;
}

const now = (): number => clock;

const subjects: Subject[] = [
  { name: 'memory', create: () => new MemoryImportJobStore(now) },
  {
    name: 'DynamoDB Local',
    create: () =>
      table === undefined
        ? undefined
        : new DynamoImportJobStore({ client: table.client, tableName: table.tableName, now }),
  },
];

function newJob(): {
  id: string;
  type: 'values';
  s3Key: string;
  params: { cubeCode: string };
  createdBy: string;
} {
  sequence += 1;
  const id = `job-${String(sequence)}`;
  return {
    id,
    type: 'values',
    s3Key: `imports/${id}/values.csv`,
    params: { cubeCode: 'DEMAND' },
    createdBy: 'planner@example.com',
  };
}

const report: ImportReport = {
  type: 'values',
  ok: true,
  issues: [],
  totalIssues: 0,
  truncated: false,
  stats: { rows: 3 },
  durationMs: 5,
};

describe.each(subjects)('ImportJobStore on $name', (subject) => {
  const store = (): ImportJobStore | undefined => subject.create();

  it('creates a pending job once and reads it back', async () => {
    const jobs = store();
    if (jobs === undefined) {
      return;
    }
    const job = newJob();
    const created = await jobs.create(job);
    expect(created).toMatchObject({
      id: job.id,
      type: 'values',
      s3Key: job.s3Key,
      params: { cubeCode: 'DEMAND' },
      status: 'pending',
      createdBy: job.createdBy,
      report: null,
      attempts: 0,
      progress: [],
      leaseOwner: null,
    });
    expect(await jobs.create(job)).toBeUndefined();
    expect(await jobs.get(job.id)).toEqual(created);
    expect(await jobs.get('job-missing')).toBeUndefined();
  });

  it('lets exactly one runner claim a pending job', async () => {
    const jobs = store();
    if (jobs === undefined) {
      return;
    }
    const job = newJob();
    await jobs.create(job);
    const results = await Promise.all(
      ['a', 'b', 'c'].map((owner) => jobs.claim(job.id, { owner, ttlMs: 60_000 })),
    );
    const winners = results.filter((result) => result !== undefined);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({
      status: 'running',
      attempts: 1,
      leaseUntil: clock + 60_000,
    });
    expect(winners[0]?.startedAt).toEqual(new Date(clock));
  });

  it('does not claim a job that is unknown, running within its lease, or finished', async () => {
    const jobs = store();
    if (jobs === undefined) {
      return;
    }
    expect(await jobs.claim('job-unknown', { owner: 'a', ttlMs: 1000 })).toBeUndefined();
    const job = newJob();
    await jobs.create(job);
    await jobs.claim(job.id, { owner: 'a', ttlMs: 1000 });
    expect(await jobs.claim(job.id, { owner: 'b', ttlMs: 1000 })).toBeUndefined();
    expect(await jobs.finish(job.id, 'a', 'succeeded', report)).toBe(true);
    clock += 10_000;
    expect(await jobs.claim(job.id, { owner: 'b', ttlMs: 1000 })).toBeUndefined();
  });

  it('lets another runner take a running job once its lease expired', async () => {
    const jobs = store();
    if (jobs === undefined) {
      return;
    }
    const job = newJob();
    await jobs.create(job);
    await jobs.claim(job.id, { owner: 'a', ttlMs: 1000 });
    await jobs.recordProgress(job.id, 'a', {
      scenario: 'BASE',
      status: 'running',
      startVersion: 4,
    });
    clock += 999;
    expect(await jobs.claim(job.id, { owner: 'b', ttlMs: 1000 })).toBeUndefined();
    clock += 2;
    const taken = await jobs.claim(job.id, { owner: 'b', ttlMs: 5000 });
    expect(taken).toMatchObject({ status: 'running', leaseOwner: 'b', attempts: 2 });
    // The first claim's start time and the progress it recorded carry over to the retry.
    expect(taken?.startedAt).not.toBeNull();
    expect(taken?.progress).toEqual([{ scenario: 'BASE', status: 'running', startVersion: 4 }]);
  });

  it('renews only for the lease owner, and only while the job runs', async () => {
    const jobs = store();
    if (jobs === undefined) {
      return;
    }
    const job = newJob();
    await jobs.create(job);
    expect(await jobs.renew(job.id, { owner: 'a', ttlMs: 1000 })).toBe(false);
    await jobs.claim(job.id, { owner: 'a', ttlMs: 1000 });
    clock += 500;
    expect(await jobs.renew(job.id, { owner: 'b', ttlMs: 1000 })).toBe(false);
    expect(await jobs.renew(job.id, { owner: 'a', ttlMs: 1000 })).toBe(true);
    expect((await jobs.get(job.id))?.leaseUntil).toBe(clock + 1000);
    // The renewed lease keeps other runners out for its whole length.
    clock += 900;
    expect(await jobs.claim(job.id, { owner: 'b', ttlMs: 1000 })).toBeUndefined();
    await jobs.finish(job.id, 'a', 'failed', report);
    expect(await jobs.renew(job.id, { owner: 'a', ttlMs: 1000 })).toBe(false);
  });

  it('keeps one progress entry per scenario, sorted, and refuses a runner that lost the job', async () => {
    const jobs = store();
    if (jobs === undefined) {
      return;
    }
    const job = newJob();
    await jobs.create(job);
    expect(await jobs.recordProgress(job.id, 'a', { scenario: 'BASE', status: 'running' })).toBe(
      false,
    );
    await jobs.claim(job.id, { owner: 'a', ttlMs: 1000 });
    await jobs.recordProgress(job.id, 'a', {
      scenario: 'UPSIDE',
      status: 'running',
      startVersion: 2,
    });
    await jobs.recordProgress(job.id, 'a', {
      scenario: 'BASE',
      status: 'running',
      startVersion: 7,
    });
    await jobs.recordProgress(job.id, 'a', {
      scenario: 'BASE',
      status: 'committed',
      startVersion: 7,
      version: 8,
      stats: { cellsCreated: 12 },
    });
    expect((await jobs.get(job.id))?.progress).toEqual([
      {
        scenario: 'BASE',
        status: 'committed',
        startVersion: 7,
        version: 8,
        stats: { cellsCreated: 12 },
      },
      { scenario: 'UPSIDE', status: 'running', startVersion: 2 },
    ]);
    clock += 5000;
    await jobs.claim(job.id, { owner: 'b', ttlMs: 1000 });
    expect(await jobs.recordProgress(job.id, 'a', { scenario: 'BASE', status: 'failed' })).toBe(
      false,
    );
    expect((await jobs.get(job.id))?.progress[0]?.status).toBe('committed');
  });

  it('stores the report and the end state, once, for the lease owner', async () => {
    const jobs = store();
    if (jobs === undefined) {
      return;
    }
    const job = newJob();
    await jobs.create(job);
    expect(await jobs.finish(job.id, 'a', 'succeeded', report)).toBe(false);
    await jobs.claim(job.id, { owner: 'a', ttlMs: 1000 });
    expect(await jobs.finish(job.id, 'b', 'succeeded', report)).toBe(false);
    const issues = Array.from({ length: 200 }, (_, row) => ({
      file: 'values.csv',
      row: row + 2,
      column: 'W1',
      reason: `"x${String(row)}" is not a decimal number`,
    }));
    const failed: ImportReport = {
      ...report,
      ok: false,
      issues,
      totalIssues: 1234,
      truncated: true,
    };
    expect(await jobs.finish(job.id, 'a', 'failed', failed)).toBe(true);
    expect(await jobs.finish(job.id, 'a', 'succeeded', report)).toBe(false);
    const stored = await jobs.get(job.id);
    expect(stored).toMatchObject({ status: 'failed', leaseUntil: null });
    expect(stored?.report).toEqual(failed);
    expect(stored?.finishedAt).toEqual(new Date(clock));
  });
});
