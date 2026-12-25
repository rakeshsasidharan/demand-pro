import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env['LOG_LEVEL'] = 'silent';
});

import {
  editOf,
  holdOf,
  leavesOf,
  queryOf,
  replicaHarness,
  weeksOf,
} from './cells/replica_test_support';
import { MemoryReasonStore, ReasonService } from './cells/reason_store';
import { MemoryAuditStore } from './event_log/memory_stores';
import { MemoryImportJobStore } from './import_pipeline/memory_job_store';
import { buildLambdaApp, createHandler } from './lambda';

const context = { callbackWaitsForEmptyEventLoop: true } as Context;

function event(method: string, path: string, body?: unknown): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: 'ANY /api/{proxy+}',
    rawPath: path,
    rawQueryString: '',
    headers: { host: 'x.execute-api.us-west-2.amazonaws.com', 'content-type': 'application/json' },
    requestContext: {
      accountId: '1',
      apiId: 'x',
      domainName: 'x.execute-api.us-west-2.amazonaws.com',
      domainPrefix: 'x',
      http: { method, path, protocol: 'HTTP/1.1', sourceIp: '203.0.113.10', userAgent: 'vitest' },
      requestId: 'r',
      routeKey: 'ANY /api/{proxy+}',
      stage: '$default',
      time: '01/Dec/2026:00:00:00 +0000',
      timeEpoch: 1_796_083_200_000,
    },
    isBase64Encoded: false,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

/** The api Lambda over the memory stores: the same routes the AWS stores serve (#152). */
async function setup() {
  const harness = await replicaHarness();
  const reasons = new MemoryReasonStore();
  await new ReasonService(reasons).create({ code: 'TEST', name: 'Test' });
  const app = buildLambdaApp(undefined, () => undefined, undefined, {
    log: harness.log,
    blobs: harness.blobs,
    audit: new MemoryAuditStore(),
    reasons,
    jobs: new MemoryImportJobStore(),
  });
  const lambdaHandler = createHandler(app);
  const call = async (method: string, path: string, body?: unknown) => {
    const result = (await lambdaHandler(event(method, path, body), context)) as {
      statusCode: number;
      body?: string;
    };
    return { status: result.statusCode, body: JSON.parse(result.body ?? 'null') as unknown };
  };
  return { harness, call, app };
}

describe('api Lambda over the S3 + DynamoDB stores', () => {
  it('serves the read endpoints from the model head and document', async () => {
    const { harness, call, app } = await setup();
    expect((await call('GET', '/api/health')).body).toMatchObject({ status: 'ok' });
    const model = await call('GET', '/api/model');
    expect(model.status).toBe(200);
    expect(model.body).toMatchObject({ modelVersion: harness.document.modelVersion });
    const worksheets = await call('GET', '/api/worksheets');
    expect(worksheets.status).toBe(200);
    const versions = await call('GET', `/api/versions?scenarioId=${harness.scenarioId}`);
    expect(versions.status).toBe(200);
    await app.close();
  });

  it('edits a leaf cell, reads it back, and holds it', async () => {
    const { harness, call, app } = await setup();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    const edit = await call(
      'PATCH',
      '/api/cells',
      editOf(harness, { product, location, period: week, value: 42, expected: null }),
    );
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ applied: [{ index: 0 }], rejected: [] });
    const read = await call(
      'POST',
      '/api/cells/query',
      queryOf(harness, [{ product, location }], [week]),
    );
    expect(read.status).toBe(200);
    expect((read.body as { values: number[][][] }).values[0]?.[0]?.[0]).toBe(42);
    const hold = await call(
      'POST',
      '/api/holds',
      holdOf(harness, { product, location, period: week }, true),
    );
    expect(hold.status).toBe(200);
    const flags = await call(
      'POST',
      '/api/cells/query',
      queryOf(harness, [{ product, location }], [week]),
    );
    expect((flags.body as { cellFlags: number[][][] }).cellFlags[0]?.[0]?.[0]).toBeGreaterThan(0);
    await app.close();
  });

  it('serves the override reasons and refuses the admin model changes without an admin', async () => {
    const { call, app } = await setup();
    const reasons = await call('GET', '/api/override-reasons');
    expect(reasons.status).toBe(200);
    const denied = await call('POST', '/api/admin/dimensions', {
      code: 'CHANNEL',
      name: 'Channel',
      levels: ['Group'],
    });
    expect([401, 403]).toContain(denied.status);
    await app.close();
  });

  it('answers a request for a scenario that does not exist with 404', async () => {
    const { harness, call, app } = await setup();
    const response = await call('POST', '/api/cells/query', {
      ...queryOf(harness, [], []),
      scenarioId: '999999',
    });
    expect(response.status).toBe(404);
    await app.close();
  });
});
