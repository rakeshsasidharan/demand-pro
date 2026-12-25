import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { projectBatch, type ProjectionRecord } from '../event_log/audit_projection';
import { MemoryAuditStore } from '../event_log/memory_stores';
import { projectStreamEvent, recordOf } from '../projection_lambda';
import { DocumentOverrideService } from './document_override_service';
import { MemoryReasonStore, ReasonService } from './reason_store';
import { overrideRoutes } from './override_routes';
import { ReplicaCellEditService } from './replica_cell_services';
import {
  editOf,
  holdOf,
  leavesOf,
  replicaHarness,
  rootOf,
  weeksOf,
  type ReplicaHarness,
} from './replica_test_support';

async function recordsOf(harness: ReplicaHarness): Promise<ProjectionRecord[]> {
  const tail = await harness.log.tail(harness.scenarioId);
  const entries = await harness.log.range(harness.scenarioId, 1, tail?.version ?? 1);
  return entries.map((entry) => ({ sequenceNumber: String(entry.version), entry }));
}

describe('the audit projection and the history route', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function setup() {
    const harness = await replicaHarness();
    const reasons = new ReasonService(new MemoryReasonStore());
    await reasons.create({ code: 'PROMO', name: 'Promotion' });
    const instance = harness.instance();
    const edits = new ReplicaCellEditService(instance.registry, reasons);
    const audit = new MemoryAuditStore();
    const service = new DocumentOverrideService(instance.registry, reasons, audit);
    app = Fastify();
    await app.register(overrideRoutes, { prefix: '/api', service });
    await app.ready();
    return { harness, reasons, instance, edits, audit, service };
  }

  it('lists history from the projection, newest first, with reason names', async () => {
    const { harness, edits, audit, instance } = await setup();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    await edits.edit(
      editOf(harness, {
        product,
        location,
        period: week,
        value: 10,
        expected: null,
        reasonCode: 'PROMO',
      }),
      'ann@example.com',
    );
    await edits.edit(
      editOf(harness, {
        product,
        location,
        period: week,
        value: 14,
        expected: 10,
        reasonCode: 'PROMO',
      }),
      'bob@example.com',
    );
    await instance.holds.setHeld(
      holdOf(harness, { product, location, period: week }, true),
      'ann@example.com',
    );

    const url = (members: Record<string, string>) =>
      `/api/cells/history?scenarioId=${harness.scenarioId}&measureId=${harness.forecastId}&periodId=${week}&members=${encodeURIComponent(JSON.stringify(members))}`;
    const members = {
      [harness.document.dimensions[0]?.id as string]: product,
      [harness.document.dimensions[1]?.id as string]: location,
    };
    // Nothing is projected yet: the history lags the commit.
    expect((await (app as FastifyInstance).inject({ url: url(members) })).json()).toEqual({
      entries: [],
    });

    await projectBatch(await recordsOf(harness), audit, harness.blobs);
    const response = await (app as FastifyInstance).inject({ url: url(members) });
    expect(response.statusCode).toBe(200);
    const { entries } = response.json() as {
      entries: Array<{
        user: string;
        method: string;
        newAggregate: number | null;
        reasonName: string | null;
      }>;
    };
    expect(entries.map((entry) => entry.method)).toEqual(['hold', 'set', 'set']);
    expect(entries[1]).toMatchObject({
      user: 'bob@example.com',
      newAggregate: 14,
      reasonName: 'Promotion',
    });
    expect(entries[2]).toMatchObject({ user: 'ann@example.com', newAggregate: 10 });

    // An aggregate cell over the edited leaf sees its edits; a cell elsewhere does not.
    const all = rootOf(harness.document, 'PRODUCT');
    const wide = await (app as FastifyInstance).inject({
      url: url({ [harness.document.dimensions[0]?.id as string]: all }),
    });
    expect((wide.json() as { entries: unknown[] }).entries).toHaveLength(3);
    const other = leavesOf(harness.document, 'PRODUCT')[1] as string;
    const elsewhere = await (app as FastifyInstance).inject({
      url: url({ [harness.document.dimensions[0]?.id as string]: other }),
    });
    expect((elsewhere.json() as { entries: unknown[] }).entries).toEqual([]);
  });

  it('writes the same items when a batch is replayed or arrives out of order', async () => {
    const { harness, edits, audit, instance } = await setup();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    await edits.edit(
      editOf(harness, {
        product,
        location,
        period: week,
        value: 1,
        expected: null,
        reasonCode: 'PROMO',
      }),
    );
    await instance.holds.setHeld(holdOf(harness, { product, location, period: week }, true));
    const records = await recordsOf(harness);

    await projectBatch(records, audit, harness.blobs);
    const once = audit.size;
    expect(once).toBe(2);
    await projectBatch(records, audit, harness.blobs);
    await projectBatch([...records].reverse(), audit, harness.blobs);
    expect(audit.size).toBe(once);
  });

  it('reads the audit rows of a delta that went to S3', async () => {
    const harness = await replicaHarness();
    const writer = harness.instance({ inlineLimitBytes: 64 });
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    await writer.edits.edit(
      editOf(harness, { product, location, period: week, value: 3, expected: null }),
    );
    const records = await recordsOf(harness);
    expect(records[1]?.entry?.blobKey).toBeDefined();
    const audit = new MemoryAuditStore();
    const result = await projectBatch(records, audit, harness.blobs);
    expect(result).toMatchObject({ failed: [], auditWritten: 1 });
  });

  it('reports a record it cannot project and keeps the others', async () => {
    const harness = await replicaHarness();
    const writer = harness.instance({ inlineLimitBytes: 64 });
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    await writer.edits.edit(
      editOf(harness, { product, location, period: week, value: 3, expected: null }),
    );
    const [genesis, delta] = await recordsOf(harness);
    const broken = {
      sequenceNumber: '9',
      entry: {
        ...(delta?.entry as NonNullable<typeof delta>['entry']),
        blobKey: 'deltas/missing.bin',
      } as never,
    };
    const result = await projectBatch(
      [genesis as never, broken],
      new MemoryAuditStore(),
      harness.blobs,
    );
    expect(result.failed).toEqual(['9']);
  });

  it('projects stream records of the table, with binary attributes as base64', async () => {
    const harness = await replicaHarness();
    const writer = harness.instance();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    await writer.edits.edit(
      editOf(harness, { product, location, period: week, value: 3, expected: null }),
      'ann@example.com',
    );
    const entry = await harness.log.get(harness.scenarioId, 2);
    const image = {
      pk: { S: `SCN#${harness.scenarioId}` },
      sk: { S: 'V#000000000002' },
      scenarioId: { S: harness.scenarioId },
      version: { N: '2' },
      commitId: { S: entry?.commitId as string },
      attempt: { N: '1' },
      epoch: { N: '1' },
      kind: { S: 'delta' },
      at: { N: String(entry?.at) },
      user: { S: 'ann@example.com' },
      payload: { B: Buffer.from(entry?.payload as Uint8Array).toString('base64') },
    };
    const head = {
      pk: { S: 'MODEL' },
      sk: { S: 'HEAD' },
      version: { N: '2' },
      changeUser: { S: 'root@example.com' },
      changeEntity: { S: 'measure' },
      changeEntityId: { S: '3' },
      changeAction: { S: 'update' },
      changeSummary: { S: '{}' },
    };
    const event = {
      Records: [
        { eventName: 'INSERT', dynamodb: { SequenceNumber: '1', NewImage: image } },
        {
          eventName: 'MODIFY',
          dynamodb: { SequenceNumber: '2', NewImage: head, ApproximateCreationDateTime: 5 },
        },
        { eventName: 'REMOVE', dynamodb: { SequenceNumber: '3' } },
        {
          eventName: 'INSERT',
          dynamodb: {
            SequenceNumber: '4',
            NewImage: { pk: { S: 'CONFIG' }, sk: { S: 'REASONS' } },
          },
        },
      ],
    } as never;
    expect(recordOf((event as { Records: never[] }).Records[3] as never)).toBeUndefined();
    const audit = new MemoryAuditStore();
    const response = await projectStreamEvent(event, { store: audit, blobs: harness.blobs });
    expect(response.batchItemFailures).toEqual([]);
    expect(audit.size).toBe(2);
    const log = await audit.queryModelLog({ limit: 10 });
    expect(log.items[0]).toMatchObject({
      version: 2,
      at: 5000,
      change: { user: 'root@example.com' },
    });
  });
});

describe('override reasons on one item', () => {
  async function build() {
    const store = new MemoryReasonStore();
    const service = new ReasonService(store);
    const app = Fastify();
    await app.register(overrideRoutes, {
      prefix: '/api',
      service: {
        listReasons: (options) => service.list(options),
        createReason: (input) => service.create(input),
        updateReason: (id, input) => service.update(id, input),
        history: () => Promise.resolve({ entries: [] }),
      },
    });
    await app.ready();
    return { app, service, store };
  }

  it('creates, updates and lists reasons through the admin routes as today', async () => {
    const { app, service } = await build();
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/override-reasons',
      payload: { code: 'PROMO', name: 'Promotion' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({
      data: { id: '1', code: 'PROMO', name: 'Promotion', active: true, sortOrder: 1 },
    });
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/admin/override-reasons',
      payload: { code: 'PROMO', name: 'Again' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ error: { code: 'conflict' } });
    await service.create({ code: 'LATE', name: 'Late', sortOrder: 0 });
    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/admin/override-reasons/1',
      payload: { active: false },
    });
    expect(patched.json()).toMatchObject({ data: { id: '1', active: false } });
    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/admin/override-reasons/99',
      payload: { name: 'x' },
    });
    expect(missing.statusCode).toBe(404);

    const active = await app.inject({ url: '/api/override-reasons' });
    expect(
      (active.json() as { reasons: Array<{ code: string }> }).reasons.map((r) => r.code),
    ).toEqual(['LATE']);
    const all = await app.inject({ url: '/api/admin/override-reasons' });
    expect((all.json() as { reasons: Array<{ code: string }> }).reasons.map((r) => r.code)).toEqual(
      ['LATE', 'PROMO'],
    );
    await app.close();
  });

  it('never loses a reason or reuses an id when creates race', async () => {
    const { service } = await build();
    const codes = Array.from({ length: 8 }, (_, i) => `C${String(i)}`);
    const created = await Promise.all(codes.map((code) => service.create({ code, name: code })));
    expect(new Set(created.map((reason) => reason.id)).size).toBe(8);
    expect((await service.list({ activeOnly: false })).map((r) => r.code).sort()).toEqual(codes);
    const same = await Promise.allSettled([
      service.create({ code: 'DUP', name: 'a' }),
      service.create({ code: 'DUP', name: 'b' }),
    ]);
    expect(same.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('answers whether codes are active, and leaves unknown ones out', async () => {
    const { service } = await build();
    await service.create({ code: 'A', name: 'A' });
    await service.create({ code: 'B', name: 'B', active: false });
    expect(await service.activeByCode(['A', 'B', 'C'])).toEqual(
      new Map([
        ['A', true],
        ['B', false],
      ]),
    );
  });
});
