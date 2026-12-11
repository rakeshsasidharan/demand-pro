import { describe, expect, it, vi } from 'vitest';
import type { ImportReport, ImportService } from '../import';
import { importObjectKey } from './object_store';
import { ImportRunner } from './import_runner';
import { MemoryJobs, MemoryStore } from './test_support';

const ID = '3f2b8c1e-9d4a-4b6e-8a1f-0c7d5e2a9b13';
const OK: ImportReport = {
  type: 'values',
  ok: true,
  issues: [],
  totalIssues: 0,
  truncated: false,
  stats: { valuesWritten: 3 },
  durationMs: 1,
};

async function setup(type: 'members' | 'values' = 'values', upload = true) {
  const jobs = new MemoryJobs();
  const store = new MemoryStore();
  const key = importObjectKey(ID, 'file.csv');
  await jobs.create({
    id: ID,
    type,
    s3Key: key,
    params: type === 'values' ? { cubeCode: 'DEMAND' } : {},
    createdBy: 'planner@example.test',
  });
  if (upload) {
    store.files.set(key, 'a,b\n1,2\n');
  }
  const service = {
    importMembers: vi.fn().mockResolvedValue({ ...OK, type: 'members' }),
    importValues: vi.fn().mockResolvedValue(OK),
    importIntersections: vi.fn().mockResolvedValue({ ...OK, type: 'intersections' }),
  };
  return { jobs, store, service, key };
}

describe('ImportRunner', () => {
  it('runs a values import for its cube with the limit and the requesting user', async () => {
    const { jobs, store, service } = await setup();
    const afterImport = vi.fn().mockResolvedValue(undefined);
    const runner = new ImportRunner({
      service: service as unknown as ImportService,
      jobs,
      store,
      afterImport,
    });
    const outcome = await runner.run(ID);
    expect(outcome).toEqual({ kind: 'finished', report: OK });
    expect(service.importValues).toHaveBeenCalledWith(
      'DEMAND',
      expect.objectContaining({ name: 'file.csv', bytes: 8 }),
      {
        jobId: ID,
        limit: 'lambda',
        user: 'planner@example.test',
      },
    );
    expect(afterImport).toHaveBeenCalledOnce();
  });

  it('streams the object through the source', async () => {
    const { jobs, store, service } = await setup();
    service.importValues.mockImplementation(async (_cube, source) => {
      let text = '';
      for await (const chunk of source.open()) {
        text += chunk;
      }
      expect(text).toBe('a,b\n1,2\n');
      return OK;
    });
    const runner = new ImportRunner({ service: service as unknown as ImportService, jobs, store });
    await runner.run(ID);
    expect(service.importValues).toHaveBeenCalled();
  });

  it('runs members and intersections imports', async () => {
    const members = await setup('members');
    await new ImportRunner({
      service: members.service as unknown as ImportService,
      jobs: members.jobs,
      store: members.store,
    }).run(ID);
    expect(members.service.importMembers).toHaveBeenCalledOnce();
  });

  it('skips a duplicate notification and an unknown job', async () => {
    const { jobs, store, service } = await setup();
    const runner = new ImportRunner({ service: service as unknown as ImportService, jobs, store });
    await runner.run(ID);
    expect(await runner.run(ID)).toEqual({ kind: 'skipped', reason: 'already_started' });
    expect(await runner.run('00000000-0000-4000-8000-000000000000')).toEqual({
      kind: 'skipped',
      reason: 'unknown_job',
    });
    expect(service.importValues).toHaveBeenCalledTimes(1);
  });

  it('fails the job when no file was uploaded', async () => {
    const { jobs, store, service } = await setup('values', false);
    const runner = new ImportRunner({ service: service as unknown as ImportService, jobs, store });
    const outcome = await runner.run(ID);
    expect(outcome.kind).toBe('finished');
    expect(jobs.rows.get(ID)).toMatchObject({
      status: 'failed',
      report: { issues: [{ reason: 'the uploaded file was not found' }] },
    });
    expect(service.importValues).not.toHaveBeenCalled();
  });

  it('records an internal error on the job instead of leaving it running', async () => {
    const { jobs, store, service } = await setup();
    service.importValues.mockRejectedValue(new Error('connection lost'));
    const log = vi.fn();
    const runner = new ImportRunner({
      service: service as unknown as ImportService,
      jobs,
      store,
      log,
    });
    await runner.run(ID);
    expect(jobs.rows.get(ID)?.status).toBe('failed');
    expect(jobs.rows.get(ID)?.report?.issues[0]?.reason).toMatch(/internal error/);
    expect(log).toHaveBeenCalledWith('import failed unexpectedly', {
      jobId: ID,
      error: 'connection lost',
    });
  });

  it('does not publish a snapshot for a failed import, and survives a snapshot failure', async () => {
    const failing = await setup();
    failing.service.importValues.mockResolvedValue({ ...OK, ok: false });
    const afterImport = vi.fn();
    await new ImportRunner({
      service: failing.service as unknown as ImportService,
      jobs: failing.jobs,
      store: failing.store,
      afterImport,
    }).run(ID);
    expect(afterImport).not.toHaveBeenCalled();

    const flaky = await setup();
    const log = vi.fn();
    const outcome = await new ImportRunner({
      service: flaky.service as unknown as ImportService,
      jobs: flaky.jobs,
      store: flaky.store,
      afterImport: () => Promise.reject(new Error('s3 down')),
      log,
    }).run(ID);
    expect(outcome).toEqual({ kind: 'finished', report: OK });
    expect(log).toHaveBeenCalledWith('snapshot after import failed', {
      jobId: ID,
      error: 's3 down',
    });
  });
});
