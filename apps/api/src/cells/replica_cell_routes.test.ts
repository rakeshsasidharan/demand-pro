import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { cellRoutes } from './cell_routes';
import {
  editOf,
  holdOf,
  leavesOf,
  queryOf,
  replicaHarness,
  weeksOf,
  type ReplicaHarness,
} from './replica_test_support';

describe('the cell routes over the scenario replica', () => {
  let app: FastifyInstance;
  let harness: ReplicaHarness;

  async function build(): Promise<void> {
    harness = await replicaHarness();
    const { queries, edits, holds } = harness.instance();
    app = Fastify();
    await app.register(cellRoutes, {
      prefix: '/api',
      service: queries,
      editService: edits,
      holdService: holds,
      resolveUser: () => 'planner@example.test',
    });
    await app.ready();
  }

  afterEach(async () => {
    await app.close();
  });

  it('serves edit, query and hold with the contracts of the SQL path', async () => {
    await build();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;

    const edit = await app.inject({
      method: 'PATCH',
      url: '/api/cells',
      payload: editOf(harness, { product, location, period: week, value: 8, expected: null }),
    });
    expect(edit.statusCode).toBe(200);
    expect(edit.headers['cache-control']).toBe('no-store');
    expect(edit.json()).toMatchObject({ versions: { model: 1, scenario: 2 } });

    const hold = await app.inject({
      method: 'POST',
      url: '/api/holds',
      payload: holdOf(harness, { product, location, period: week }, true),
    });
    expect(hold.statusCode).toBe(200);
    expect(hold.json()).toMatchObject({ versions: { scenario: 3 } });

    const query = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: queryOf(harness, [{ product, location }], [week]),
    });
    expect(query.statusCode).toBe(200);
    expect(query.json()).toMatchObject({ values: [[[8]]], versions: { scenario: 3 } });
  });

  it('answers an unknown scenario with the not_found envelope', async () => {
    await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: { ...queryOf(harness, [], []), scenarioId: '404' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'not_found' } });
  });
});
