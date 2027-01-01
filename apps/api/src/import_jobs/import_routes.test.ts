import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importRoutes } from './import_routes';
import { MemoryJobs, MemoryStore } from './test_support';
import { LAMBDA_MAX_BYTES } from '../import';
import { MAX_UPLOAD_BYTES } from './object_store';

let app: FastifyInstance;
let jobs: MemoryJobs;
let store: MemoryStore;
let allow = true;

beforeEach(async () => {
  allow = true;
  jobs = new MemoryJobs();
  store = new MemoryStore();
  app = Fastify();
  void app.register(importRoutes, {
    jobs,
    store,
    authorize: async (_request, reply) => {
      if (!allow) {
        await reply.code(403).send({ error: 'forbidden' });
      }
    },
    resolveUser: () => 'planner@example.test',
  });
  await app.ready();
});
afterEach(() => app.close());

function create(body: unknown) {
  return app.inject({ method: 'POST', url: '/api/admin/imports', payload: body as object });
}

describe('POST /api/admin/imports', () => {
  it('creates a job and returns a presigned upload for imports/<jobId>/<file>', async () => {
    const response = await create({
      type: 'values',
      fileName: 'values demand.csv',
      sizeBytes: 1024,
      cubeCode: 'DEMAND',
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ importId: string; uploadUrl: string; expiresInSeconds: number }>();
    expect(body.uploadUrl).toBe(
      `https://uploads.example.test/imports/${body.importId}/values demand.csv`,
    );
    expect(body.expiresInSeconds).toBe(900);
    expect(store.presigned).toEqual([
      { key: `imports/${body.importId}/values demand.csv`, sizeBytes: 1024 },
    ]);
    expect(jobs.rows.get(body.importId)).toMatchObject({
      type: 'values',
      status: 'pending',
      params: { cubeCode: 'DEMAND' },
      createdBy: 'planner@example.test',
    });
  });

  it('needs a dimension, not a cube, for a main items file', async () => {
    const created = await create({
      type: 'items',
      fileName: 'items_product.csv',
      sizeBytes: 10,
      dimensionCode: 'PRODUCT',
    });
    expect(created.statusCode).toBe(201);
    const { importId } = created.json<{ importId: string }>();
    expect(jobs.rows.get(importId)).toMatchObject({
      type: 'items',
      params: { dimensionCode: 'PRODUCT' },
    });
    const missing = await create({ type: 'items', fileName: 'items_product.csv', sizeBytes: 10 });
    expect(missing.statusCode).toBe(400);
    expect(missing.json<{ message: string }>().message).toMatch(/need the code of the dimension/);
  });

  it('no longer takes members files of the tree model', async () => {
    const response = await create({ type: 'members', fileName: 'members.csv', sizeBytes: 10 });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ message: string }>().message).toMatch(/type must be one of/);
    expect(jobs.rows.size).toBe(0);
  });

  it.each([
    [{ fileName: 'a.csv', sizeBytes: 1 }, /type must be one of/],
    [{ type: 'bogus', fileName: 'a.csv', sizeBytes: 1 }, /type must be one of/],
    [{ type: 'values', fileName: '../a.csv', sizeBytes: 1 }, /fileName must be a .csv/],
    [{ type: 'values', fileName: 'a.txt', sizeBytes: 1 }, /fileName must be a .csv/],
    [{ type: 'values', fileName: 'a.csv' }, /sizeBytes must be/],
    [{ type: 'values', fileName: 'a.csv', sizeBytes: 0 }, /sizeBytes must be/],
    [{ type: 'values', fileName: 'a.csv', sizeBytes: 1.5 }, /sizeBytes must be/],
    [{ type: 'values', fileName: 'a.csv', sizeBytes: 1 }, /need the code of the cube/],
    [{ type: 'holds', fileName: 'a.csv', sizeBytes: 1 }, /need the code of the cube/],
    [
      { type: 'values', fileName: 'a.csv', sizeBytes: 1, cubeCode: 'a b' },
      /need the code of the cube/,
    ],
  ])('rejects %j with a clear message', async (body, message) => {
    const response = await create(body);
    expect(response.statusCode).toBe(400);
    expect(response.json<{ message: string }>().message).toMatch(message);
    expect(jobs.rows.size).toBe(0);
  });

  it('rejects a file over the limit up front, with split guidance, and creates nothing', async () => {
    const limit = Math.min(MAX_UPLOAD_BYTES, LAMBDA_MAX_BYTES);
    const response = await create({
      type: 'intersections',
      cubeCode: 'DEMAND',
      fileName: 'intersections.csv',
      sizeBytes: limit + 1,
    });
    expect(response.statusCode).toBe(413);
    expect(response.json<{ message: string }>().message).toMatch(/split the file into several/);
    expect(jobs.rows.size).toBe(0);
    expect(store.presigned).toEqual([]);
  });

  it('accepts a file of exactly the limit', async () => {
    const limit = Math.min(MAX_UPLOAD_BYTES, LAMBDA_MAX_BYTES);
    const response = await create({
      type: 'intersections',
      cubeCode: 'DEMAND',
      fileName: 'intersections.csv',
      sizeBytes: limit,
    });
    expect(response.statusCode).toBe(201);
  });

  it('is refused when the caller is not authorized, before anything is created', async () => {
    allow = false;
    const response = await create({
      type: 'intersections',
      cubeCode: 'DEMAND',
      fileName: 'i.csv',
      sizeBytes: 1,
    });
    expect(response.statusCode).toBe(403);
    expect(jobs.rows.size).toBe(0);
  });
});

describe('GET /api/admin/imports/:id', () => {
  it('returns the status and the report', async () => {
    const created = await create({
      type: 'items',
      fileName: 'items_product.csv',
      sizeBytes: 5,
      dimensionCode: 'PRODUCT',
    });
    const { importId } = created.json<{ importId: string }>();
    const pending = await app.inject({ method: 'GET', url: `/api/admin/imports/${importId}` });
    expect(pending.json()).toMatchObject({
      id: importId,
      type: 'items',
      status: 'pending',
      fileName: 'items_product.csv',
      dimensionCode: 'PRODUCT',
      report: null,
      startedAt: null,
      finishedAt: null,
    });
    await jobs.claim(importId);
    await jobs.fail(importId, {
      type: 'items',
      ok: false,
      issues: [{ file: 'items_product.csv', row: 3, reason: 'unknown value code' }],
      totalIssues: 1,
      truncated: false,
      stats: {},
      durationMs: 5,
    });
    const failed = await app.inject({ method: 'GET', url: `/api/admin/imports/${importId}` });
    expect(failed.json()).toMatchObject({
      status: 'failed',
      report: { issues: [{ row: 3, reason: 'unknown value code' }] },
    });
  });

  it('answers 404 for an unknown or malformed id', async () => {
    for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      const response = await app.inject({ method: 'GET', url: `/api/admin/imports/${id}` });
      expect(response.statusCode).toBe(404);
    }
  });

  it('is refused when the caller is not authorized', async () => {
    allow = false;
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/imports/00000000-0000-4000-8000-000000000000',
    });
    expect(response.statusCode).toBe(403);
  });
});
