import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { S3Event } from 'aws-lambda';
import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { createTestDatabase } from '../db/test_database';
import { ImportService } from '../import';
import { loadFixtureModel } from '../import/fixture_model';
import { handleImportEvent } from './import_handler';
import { ImportJobRepository } from './import_job_repository';
import { ImportRunner } from './import_runner';
import { LocalDiskObjectStore } from './object_store';

const FIXTURE = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/small/', import.meta.url),
);
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const database = await createTestDatabase();

interface JobView {
  status: string;
  report: { ok: boolean; issues: Array<{ row: number; reason: string }>; stats: object } | null;
}

describe.skipIf(database === undefined)('import jobs: upload, import and status', () => {
  let app: FastifyInstance;
  let directory: string;
  let store: LocalDiskObjectStore;
  let runner: ImportRunner;
  let jobs: ImportJobRepository;
  const done: Array<Promise<unknown>> = [];

  beforeAll(async () => {
    await loadFixtureModel(database!.pool, FIXTURE);
    directory = await mkdtemp(join(tmpdir(), 'demandpro-import-jobs-'));
    store = new LocalDiskObjectStore(
      directory,
      (key) => `/api/admin/imports/${key.split('/')[1]}/upload`,
    );
    jobs = new ImportJobRepository(database!.pool);
    const service = new ImportService(database!.pool);
    runner = new ImportRunner({ service, jobs, store });
    // Track the background runs so tests can wait for them.
    const tracked = {
      run: (id: string) => {
        const promise = runner.run(id);
        done.push(promise);
        return promise;
      },
    } as ImportRunner;
    app = buildApp(
      {},
      {
        imports: {
          jobs,
          store,
          authorize: () => undefined,
          resolveUser: () => 'integration',
          local: { store, runner: tracked },
        },
      },
    );
    await app.ready();
    // Levels and the first members come from the CLI path; jobs import everything else.
    const first = await service.importMembers({
      levels: { name: 'levels.csv', bytes: 1, open: () => open('levels.csv') },
      members: { name: 'members.csv', bytes: 1, open: () => open('members.csv') },
    });
    expect(first.ok).toBe(true);
  });
  afterAll(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
    await database!.drop();
  });

  function open(file: string) {
    return createReadStream(`${FIXTURE}${file}`, { encoding: 'utf8' });
  }

  async function upload(
    type: string,
    file: string,
    extra: Record<string, unknown> = {},
    text?: string,
  ): Promise<{ importId: string; response: Awaited<ReturnType<FastifyInstance['inject']>> }> {
    const content = text ?? (await readFile(`${FIXTURE}${file}`, 'utf8'));
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      payload: { type, fileName: file, sizeBytes: Buffer.byteLength(content), ...extra },
    });
    expect(created.statusCode).toBe(201);
    const { importId, uploadUrl } = created.json<{ importId: string; uploadUrl: string }>();
    expect(uploadUrl).toBe(`/api/admin/imports/${importId}/upload`);
    const response = await app.inject({
      method: 'PUT',
      url: uploadUrl,
      headers: { 'content-type': 'text/csv' },
      payload: content,
    });
    return { importId, response };
  }

  async function finished(importId: string): Promise<JobView> {
    await Promise.all(done);
    const response = await app.inject({ method: 'GET', url: `/api/admin/imports/${importId}` });
    return response.json<JobView>();
  }

  async function count(sql: string): Promise<number> {
    const result = await database!.pool.query<{ n: string }>(sql);
    return Number(result.rows[0]?.n);
  }

  it('imports intersections then values through the upload endpoint and reports success', async () => {
    const intersections = await upload('intersections', 'intersections_demand.csv', {
      cubeCode: 'DEMAND',
    });
    expect(intersections.response.statusCode).toBe(202);
    const first = await finished(intersections.importId);
    expect(first).toMatchObject({ status: 'succeeded', report: { ok: true } });
    expect(await count('SELECT count(*) AS n FROM intersection')).toBeGreaterThan(0);

    const values = await upload('values', 'values_demand.csv', { cubeCode: 'DEMAND' });
    const second = await finished(values.importId);
    expect(second).toMatchObject({ status: 'succeeded', report: { ok: true } });
    expect(await count('SELECT count(*) AS n FROM planning_value')).toBeGreaterThan(0);
    const audit = await count(`SELECT count(*) AS n FROM edit_operation WHERE source = 'import'`);
    expect(audit).toBeGreaterThan(0);
    const row = await database!.pool.query<{ created_by: string }>(
      'SELECT created_by FROM import_job WHERE id = $1',
      [values.importId],
    );
    expect(row.rows[0]?.created_by).toBe('integration');
  });

  it('reports validation problems with row numbers and saves nothing', async () => {
    const before = await count('SELECT count(*) AS n FROM planning_value');
    const bad = await upload(
      'values',
      'values_bad.csv',
      { cubeCode: 'DEMAND' },
      'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W11\nNOPE,P50,SKU-001,SIT-06,5\n',
    );
    const view = await finished(bad.importId);
    expect(view.status).toBe('failed');
    expect(view.report?.issues[0]).toMatchObject({ row: 2 });
    expect(await count('SELECT count(*) AS n FROM planning_value')).toBe(before);
  });

  it('fails an import for an unknown cube with a clear reason', async () => {
    const result = await upload('values', 'values_x.csv', { cubeCode: 'NOPE' }, 'a\n1\n');
    const view = await finished(result.importId);
    expect(view.status).toBe('failed');
    expect(view.report?.issues[0]?.reason).toMatch(/cube/i);
  });

  it('refuses a second upload to the same import', async () => {
    const { importId } = await upload('members', 'members.csv');
    await finished(importId);
    const again = await app.inject({
      method: 'PUT',
      url: `/api/admin/imports/${importId}/upload`,
      headers: { 'content-type': 'text/csv' },
      payload: 'x',
    });
    expect(again.statusCode).toBe(409);
  });

  it('answers 404 when uploading to an unknown import', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: '/api/admin/imports/00000000-0000-4000-8000-000000000000/upload',
      headers: { 'content-type': 'text/csv' },
      payload: 'x',
    });
    expect(response.statusCode).toBe(404);
  });

  it('runs the import once when S3 delivers the same event twice at the same time', async () => {
    const content = 'dimension_code,code,name,parent_code,depth,sort_order,attributes\n';
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      payload: { type: 'members', fileName: 'again.csv', sizeBytes: content.length },
    });
    const { importId } = created.json<{ importId: string }>();
    const { Readable } = await import('node:stream');
    await store.write(`imports/${importId}/again.csv`, Readable.from([content]), 1000);
    const event = {
      Records: [{ s3: { object: { key: `imports/${importId}/again.csv` } } }],
    } as unknown as S3Event;
    const [a, b] = await Promise.all([
      handleImportEvent(event, runner),
      handleImportEvent(event, runner),
    ]);
    expect(a.processed + b.processed).toBe(1);
    expect(a.skipped + b.skipped).toBe(1);
    expect((await jobs.get(importId))?.status).toBe('succeeded');
  });

  it('marks the job failed when the event arrives but no file is there', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      payload: { type: 'members', fileName: 'gone.csv', sizeBytes: 5 },
    });
    const { importId } = created.json<{ importId: string }>();
    const result = await handleImportEvent(
      {
        Records: [{ s3: { object: { key: `imports/${importId}/gone.csv` } } }],
      } as unknown as S3Event,
      runner,
    );
    expect(result.processed).toBe(1);
    const job = await jobs.get(importId);
    expect(job?.status).toBe('failed');
    expect(job?.report?.issues[0]?.reason).toBe('the uploaded file was not found');
  });
});
