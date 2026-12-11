import { ErrorEnvelopeSchema } from '@demandpro/domain';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CellEditService } from './cell_edit_service';
import type { CellQueryService } from './cell_query_service';
import { cellRoutes } from './cell_routes';
import { CellRequestError } from './errors';

const body = {
  scenarioId: '1',
  worksheetId: '2',
  edits: [{ members: { '3': '4' }, measureId: '5', periodId: '6', value: 10, expectedValue: 8 }],
};
const result = { versions: { model: 1, scenario: 2 }, applied: [], rejected: [] };

describe('PATCH /cells routing', () => {
  let app: FastifyInstance;

  async function build(
    editService: Pick<CellEditService, 'edit'> | undefined,
    resolveUser?: () => string | undefined,
  ): Promise<void> {
    app = Fastify();
    await app.register(cellRoutes, {
      prefix: '/api',
      service: {} as CellQueryService,
      ...(editService === undefined ? {} : { editService: editService as CellEditService }),
      ...(resolveUser === undefined ? {} : { resolveUser }),
    });
    await app.ready();
  }

  afterEach(async () => {
    await app.close();
  });

  const patch = (payload: unknown) =>
    app.inject({ method: 'PATCH', url: '/api/cells', payload: payload as object });

  it('hands a valid batch and the resolved user to the edit service', async () => {
    const edit = vi.fn().mockResolvedValue(result);
    await build({ edit }, () => 'planner@example.test');
    const response = await patch(body);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(result);
    expect(edit).toHaveBeenCalledWith(body, 'planner@example.test');
  });

  it('passes no user when nobody resolves one', async () => {
    const edit = vi.fn().mockResolvedValue(result);
    await build({ edit });
    await patch({ ...body, source: 'paste', dryRun: true });
    expect(edit).toHaveBeenCalledWith({ ...body, source: 'paste', dryRun: true }, undefined);
  });

  it.each([
    ['no edits', { ...body, edits: [] }],
    ['an unknown field', { ...body, extra: true }],
    ['a bad source', { ...body, source: 'api' }],
    ['a non-numeric value', { ...body, edits: [{ ...body.edits[0], value: 'ten' }] }],
    ['too many edits', { ...body, edits: Array.from({ length: 5001 }, () => body.edits[0]) }],
  ])('answers 400 for %s without calling the service', async (_name, payload) => {
    const edit = vi.fn();
    await build({ edit });
    const response = await patch(payload);
    expect(response.statusCode).toBe(400);
    expect(ErrorEnvelopeSchema.parse(response.json()).error.code).toBe('validation_error');
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([
    [new CellRequestError(404, 'not_found', 'Scenario "1" does not exist'), 404, 'not_found'],
    [new CellRequestError(409, 'model_changed', 'changed'), 409, 'model_changed'],
    [new CellRequestError(400, 'validation_error', 'bad'), 400, 'validation_error'],
    [new Error('database down'), 500, 'internal_error'],
  ])('maps %s to an error envelope', async (error, status, code) => {
    await build({ edit: vi.fn().mockRejectedValue(error) });
    const response = await patch(body);
    expect(response.statusCode).toBe(status);
    expect(ErrorEnvelopeSchema.parse(response.json()).error.code).toBe(code);
    expect(response.body).not.toContain('database down');
  });

  it('has no PATCH route when no edit service is configured', async () => {
    await build(undefined);
    expect((await patch(body)).statusCode).toBe(404);
  });
});
