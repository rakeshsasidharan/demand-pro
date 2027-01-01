import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImportReport } from '../import';
import { MemoryStore } from '../import_jobs/test_support';
import { ImportJobRunner } from './import_job_runner';
import type { ImportPipeline } from './import_pipeline';
import { MemoryImportJobStore } from './memory_job_store';
import { fixtureText, loadedHarness, nextJobId, type ImportHarness } from './test_support';
import { textValuesSource } from './values_source';

vi.setConfig({ testTimeout: 60_000 });

const HEADER = 'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01,Y2025-W02';
const FILE = `${HEADER}\nBASELINE,P50,SKU-001,SIT-06,1,2\nWORKING,P50,SKU-001,SIT-06,3,4\n`;

interface Setup {
  readonly harness: ImportHarness;
  readonly store: MemoryStore;
  readonly clock: { now: number };
  readonly runner: ImportJobRunner;
  submit(
    text?: string,
    type?: 'values' | 'holds' | 'items' | 'intersections',
    params?: { cubeCode?: string; dimensionCode?: string },
  ): Promise<string>;
}

async function setup(): Promise<Setup> {
  const clock = { now: 1_000_000 };
  const harness = await loadedHarness({ now: () => clock.now });
  const store = new MemoryStore();
  let owners = 0;
  const runner = new ImportJobRunner({
    jobs: harness.jobs,
    pipeline: harness.pipeline,
    store,
    attributeModel: harness.models,
    newOwner: () => `runner-${String((owners += 1))}`,
    leaseMs: 60_000,
    // The lease is renewed by its own timer, which these tests do not need; one test does.
    renewEveryMs: 3_600_000,
  });
  return {
    harness,
    store,
    clock,
    runner,
    async submit(text = FILE, type = 'values', params = { cubeCode: 'DEMAND' }) {
      const id = nextJobId();
      const key = `imports/${id}/file.csv`;
      store.files.set(key, text);
      await harness.jobs.create({
        id,
        type,
        s3Key: key,
        params,
        createdBy: 'planner@example.com',
      });
      return id;
    },
  };
}

function baseEntries(harness: ImportHarness, code: string, jobId: string): Promise<number> {
  const scenario = harness.document.scenarios.find((s) => s.code === code)?.id as string;
  return harness.memory
    .range(scenario, 1, 1000)
    .then((entries) => entries.filter((e) => e.commitId === `import:${jobId}:${code}`).length);
}

describe('ImportJobRunner', () => {
  it('runs a holds job with the holds import and records its progress', async () => {
    const { runner, harness, submit } = await setup();
    const id = await submit(
      'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W02\nBASELINE,CONSENSUS,SKU-001,SIT-06,1\n',
      'holds',
    );
    const outcome = await runner.run(id);
    expect(outcome).toMatchObject({
      kind: 'finished',
      report: { ok: true, type: 'holds', stats: { holdsCreated: 1 } },
    });
    expect((await harness.jobs.get(id))?.progress.map((p) => [p.scenario, p.status])).toEqual([
      ['BASELINE', 'committed'],
    ]);
  });

  it('claims a pending job, runs it and stores the report and the per scenario progress', async () => {
    const { runner, harness, submit } = await setup();
    const id = await submit();
    const outcome = await runner.run(id);
    expect(outcome).toMatchObject({ kind: 'finished', report: { ok: true, type: 'values' } });
    const job = await harness.jobs.get(id);
    expect(job).toMatchObject({ status: 'succeeded', attempts: 1, leaseOwner: 'runner-1' });
    expect(job?.report).toMatchObject({ ok: true, stats: { rows: 2, cellsCreated: 4 } });
    expect(job?.progress.map((p) => [p.scenario, p.status])).toEqual([
      ['BASELINE', 'committed'],
      ['WORKING', 'committed'],
    ]);
    expect(job?.progress[0]?.startVersion).toBeDefined();
    expect(await baseEntries(harness, 'BASELINE', id)).toBe(1);
  });

  it('records a rejected file as a failed job with its issues', async () => {
    const { runner, harness, submit } = await setup();
    const id = await submit(`${HEADER}\nNOPE,P50,SKU-001,SIT-06,1,2\n`);
    const outcome = await runner.run(id);
    expect(outcome).toMatchObject({ kind: 'finished', report: { ok: false } });
    expect(await harness.jobs.get(id)).toMatchObject({ status: 'failed' });
    expect((await harness.jobs.get(id))?.report?.issues[0]?.reason).toBe(
      'unknown scenario code "NOPE"',
    );
  });

  it('runs items and intersections jobs too', async () => {
    const { runner, harness, submit } = await setup();
    const items = await submit(fixtureText('items_product.csv'), 'items', {
      dimensionCode: 'PRODUCT',
    });
    expect(await runner.run(items)).toMatchObject({
      kind: 'finished',
      report: { ok: true, type: 'items' },
    });
    expect((await harness.jobs.get(items))?.status).toBe('succeeded');
    const noDimension = await submit(fixtureText('items_product.csv'), 'items', {});
    expect(await runner.run(noDimension)).toMatchObject({
      kind: 'finished',
      report: { ok: false, issues: [{ reason: 'the import has no dimension' }] },
    });
    const intersections = await submit('PRODUCT,LOCATION\nSKU-001,SIT-06\n', 'intersections');
    expect(await runner.run(intersections)).toMatchObject({
      kind: 'finished',
      report: { ok: true, stats: { intersectionsExisting: 1 } },
    });
  });

  it('skips an unknown job, and a job whose file is missing fails with a report', async () => {
    const { runner, harness, store, submit } = await setup();
    expect(await runner.run('job-none')).toEqual({ kind: 'skipped', reason: 'unknown_job' });
    const id = await submit();
    store.files.clear();
    const outcome = await runner.run(id);
    expect(outcome).toMatchObject({
      kind: 'finished',
      report: { ok: false, issues: [{ reason: 'the uploaded file was not found' }] },
    });
    expect((await harness.jobs.get(id))?.status).toBe('failed');
  });

  it('applies a redelivered S3 event once: parallel deliveries and late ones write nothing twice', async () => {
    const { runner, harness, submit, clock } = await setup();
    const id = await submit();
    const outcomes = await Promise.all([runner.run(id), runner.run(id), runner.run(id)]);
    expect(outcomes.filter((o) => o.kind === 'finished')).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === 'skipped')).toEqual([
      { kind: 'skipped', reason: 'already_started' },
      { kind: 'skipped', reason: 'already_started' },
    ]);
    // A delivery after the job finished, long after the lease would have run out.
    clock.now += 3_600_000;
    expect(await runner.run(id)).toEqual({ kind: 'skipped', reason: 'already_started' });
    expect(await baseEntries(harness, 'BASELINE', id)).toBe(1);
    expect(await baseEntries(harness, 'WORKING', id)).toBe(1);
    expect((await harness.jobs.get(id))?.attempts).toBe(1);
  });

  describe('a runner that dies', () => {
    /** Runs the pipeline as a runner that claims the job and then disappears when `die` says so. */
    async function dyingRun(
      { harness, store, clock }: Setup,
      id: string,
      die: (progress: { scenario: string; status: string }) => boolean,
    ): Promise<void> {
      const job = await harness.jobs.claim(id, { owner: 'dead-runner', ttlMs: 60_000 });
      const key = job?.s3Key as string;
      const source = textValuesSource('file.csv', store.files.get(key) as string);
      await expect(
        harness.pipeline.importValues('DEMAND', source, {
          jobId: id,
          onProgress: async (progress) => {
            if (die(progress)) {
              throw new Error('the Lambda died');
            }
            await harness.jobs.recordProgress(id, 'dead-runner', progress);
          },
        }),
      ).rejects.toThrow('the Lambda died');
      // Its lease runs out; nothing renews it.
      clock.now += 61_000;
    }

    it('resumes after the lease expires and skips the scenarios that landed', async () => {
      const state = await setup();
      const id = await state.submit();
      // Dies as it starts WORKING, after BASELINE landed and was recorded.
      await dyingRun(state, id, (p) => p.scenario === 'WORKING' && p.status === 'running');
      expect(
        (await state.harness.jobs.get(id))?.progress.map((p) => [p.scenario, p.status]),
      ).toEqual([['BASELINE', 'committed']]);
      // While the lease holds, a redelivery waits; after it, the job is taken again.
      state.clock.now -= 30_000;
      expect(await state.runner.run(id)).toEqual({ kind: 'skipped', reason: 'already_started' });
      state.clock.now += 30_000;
      const outcome = await state.runner.run(id);
      expect(outcome).toMatchObject({ kind: 'finished', report: { ok: true } });
      expect(await baseEntries(state.harness, 'BASELINE', id)).toBe(1);
      expect(await baseEntries(state.harness, 'WORKING', id)).toBe(1);
      const job = await state.harness.jobs.get(id);
      expect(job).toMatchObject({ status: 'succeeded', attempts: 2 });
      expect(job?.report?.scenarioOutcomes?.map((o) => [o.scenario, o.status])).toEqual([
        ['BASELINE', 'committed'],
        ['WORKING', 'committed'],
      ]);
    });

    it('finds a commit that landed before the progress was recorded, and does not write it twice', async () => {
      const state = await setup();
      const id = await state.submit();
      // BASELINE's base lands, then the runner dies before it can record that it did.
      await dyingRun(state, id, (p) => p.scenario === 'BASELINE' && p.status === 'committed');
      expect(await baseEntries(state.harness, 'BASELINE', id)).toBe(1);
      const stored = await state.harness.jobs.get(id);
      expect(stored?.progress).toEqual([
        { scenario: 'BASELINE', status: 'running', startVersion: expect.any(Number) as number },
      ]);
      const outcome = await state.runner.run(id);
      expect(outcome).toMatchObject({ kind: 'finished', report: { ok: true } });
      expect(await baseEntries(state.harness, 'BASELINE', id)).toBe(1);
      const report = (await state.harness.jobs.get(id))?.report;
      const landed = (
        await state.harness.memory.range(state.harness.document.scenarios[0]?.id as string, 1, 1000)
      ).find((entry) => entry.commitId === `import:${id}:BASELINE`);
      expect(report?.scenarioVersions?.['BASELINE']).toBe(landed?.version);
    });

    it('retries a scenario that failed, and only that one', async () => {
      const state = await setup();
      const id = await state.submit();
      const real = state.harness.registry.commit.bind(state.harness.registry);
      const working = state.harness.document.scenarios.find((s) => s.code === 'WORKING')?.id;
      let failures = 1;
      state.harness.registry.commit = (async (scenarioId, request) => {
        if (scenarioId === working && failures > 0) {
          failures -= 1;
          const { CellRequestError } = await import('../cells/errors');
          throw new CellRequestError(
            409,
            'scenario_busy',
            'The scenario is busy with other edits; try again shortly',
          );
        }
        return real(scenarioId, request);
      }) as typeof state.harness.registry.commit;
      const first = await state.runner.run(id);
      expect(first).toMatchObject({ kind: 'finished', report: { ok: false } });
      expect((await state.harness.jobs.get(id))?.status).toBe('failed');
      // A failed job is final: the file is uploaded again as a new job, which writes only what is missing.
      const again = await state.submit();
      const second = await state.runner.run(again);
      expect(second).toMatchObject({ kind: 'finished', report: { ok: true } });
      expect(
        second.kind === 'finished' && second.report.scenarioOutcomes?.map((o) => o.status),
      ).toEqual(['unchanged', 'committed']);
    });
  });

  it('stops the job as failed, keeping its progress, when the pipeline hits an unexpected error', async () => {
    const { harness, store, submit } = await setup();
    const id = await submit();
    const broken = {
      importValues: async (
        _cube: string,
        _source: unknown,
        request: { onProgress?: (p: never) => Promise<void> },
      ) => {
        await request.onProgress?.({
          scenario: 'BASELINE',
          status: 'committed',
          version: 5,
        } as never);
        throw new Error('DynamoDB is down');
      },
    } as unknown as ImportPipeline;
    const logged: string[] = [];
    const runner = new ImportJobRunner({
      jobs: harness.jobs,
      pipeline: broken,
      store,
      log: (message) => logged.push(message),
    });
    const outcome = await runner.run(id);
    expect(outcome).toMatchObject({ kind: 'finished', report: { ok: false } });
    expect(logged).toContain('import failed unexpectedly');
    const job = await harness.jobs.get(id);
    expect(job?.status).toBe('failed');
    expect(job?.progress).toEqual([{ scenario: 'BASELINE', status: 'committed', version: 5 }]);
  });

  describe('the lease', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const okReport: ImportReport = {
      type: 'values',
      ok: true,
      issues: [],
      totalIssues: 0,
      truncated: false,
      stats: {},
      durationMs: 1,
    };

    it('is renewed while the job runs, so no other runner takes a long import', async () => {
      const jobs = new MemoryImportJobStore();
      const store = new MemoryStore();
      store.files.set('imports/long/file.csv', FILE);
      await jobs.create({
        id: 'long',
        type: 'values',
        s3Key: 'imports/long/file.csv',
        params: { cubeCode: 'DEMAND' },
        createdBy: null,
      });
      const slow = {
        importValues: async () => {
          await new Promise((resolve) => setTimeout(resolve, 700));
          return okReport;
        },
      } as unknown as ImportPipeline;
      const runner = new ImportJobRunner({
        jobs,
        pipeline: slow,
        store,
        leaseMs: 250,
        renewEveryMs: 40,
        newOwner: () => 'owner',
      });
      const running = runner.run('long');
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Twice the lease has passed; the job is still held.
      expect(await jobs.claim('long', { owner: 'thief', ttlMs: 250 })).toBeUndefined();
      expect(await running).toMatchObject({ kind: 'finished' });
      expect((await jobs.get('long'))?.status).toBe('succeeded');
    });

    it('stops the run when a renewal finds the job taken over, and leaves the job to its new owner', async () => {
      const jobs = new MemoryImportJobStore();
      const store = new MemoryStore();
      store.files.set('imports/taken/file.csv', FILE);
      await jobs.create({
        id: 'taken',
        type: 'values',
        s3Key: 'imports/taken/file.csv',
        params: { cubeCode: 'DEMAND' },
        createdBy: null,
      });
      let sawAbort: unknown;
      const pipeline = {
        importValues: async (_c: string, _s: unknown, request: { signal: AbortSignal }) => {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener('abort', () => resolve());
          });
          sawAbort = request.signal.reason;
          request.signal.throwIfAborted();
          return okReport;
        },
      } as unknown as ImportPipeline;
      // A job store whose renewal says the lease is gone: another runner holds it now.
      const renewal = vi.spyOn(jobs, 'renew').mockResolvedValue(false);
      const runner = new ImportJobRunner({
        jobs,
        pipeline,
        store,
        leaseMs: 1000,
        renewEveryMs: 10,
        newOwner: () => 'old',
      });
      const outcome = await runner.run('taken');
      expect(outcome).toEqual({ kind: 'skipped', reason: 'already_started' });
      expect(renewal).toHaveBeenCalled();
      expect(sawAbort).toMatchObject({ name: 'LeaseLostError' });
      // The old runner wrote no end state; the job still belongs to whoever claims it next.
      expect(await jobs.get('taken')).toMatchObject({ status: 'running', report: null });
    });

    it('does not let a runner that lost its lease finish the job', async () => {
      const jobs = new MemoryImportJobStore();
      const store = new MemoryStore();
      store.files.set('imports/late/file.csv', FILE);
      await jobs.create({
        id: 'late',
        type: 'values',
        s3Key: 'imports/late/file.csv',
        params: { cubeCode: 'DEMAND' },
        createdBy: null,
      });
      const slow = {
        importValues: async () => {
          // The lease expires and another runner takes the job while this one is still working.
          await new Promise((resolve) => setTimeout(resolve, 60));
          return okReport;
        },
      } as unknown as ImportPipeline;
      let clock = 0;
      const expiring = new MemoryImportJobStore(() => clock);
      await expiring.create({
        id: 'late',
        type: 'values',
        s3Key: 'imports/late/file.csv',
        params: { cubeCode: 'DEMAND' },
        createdBy: null,
      });
      const runner = new ImportJobRunner({
        jobs: expiring,
        pipeline: slow,
        store,
        leaseMs: 100,
        renewEveryMs: 3_600_000,
        newOwner: () => 'slow',
      });
      const running = runner.run('late');
      await new Promise((resolve) => setTimeout(resolve, 20));
      clock = 500;
      expect(await expiring.claim('late', { owner: 'fast', ttlMs: 100 })).toMatchObject({
        attempts: 2,
      });
      expect(await running).toEqual({ kind: 'skipped', reason: 'already_started' });
      expect(await expiring.get('late')).toMatchObject({ status: 'running', leaseOwner: 'fast' });
    });
  });
});
