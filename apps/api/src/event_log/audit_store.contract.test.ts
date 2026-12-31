import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryReasonStore, DynamoReasonStore, type ReasonStore } from '../cells/reason_store';
import { auditSortKey, auditPartition, type AuditItem, type AuditStore } from './audit_projection';
import { DynamoAuditStore } from './dynamo_audit_store';
import { MemoryAuditStore } from './memory_stores';
import { createTestTable, type TestTable } from './test_dynamo';

/**
 * The audit store and the reasons store, run against the in-memory references and DynamoDB
 * Local. The DynamoDB half skips when no DynamoDB Local is reachable (no Docker and no
 * DEMANDPRO_TEST_DYNAMODB_URL).
 */
let table: TestTable | undefined;

beforeAll(async () => {
  table = await createTestTable();
}, 120_000);

afterAll(async () => {
  await table?.stop();
});

function item(version: number, index: number, at = version * 1000): AuditItem {
  return {
    pk: auditPartition('1', '7'),
    sk: auditSortKey(at, version, index),
    scenarioId: '1',
    measureId: '7',
    version,
    index,
    at,
    user: 'ann@example.com',
    row: {
      measureId: '7',
      scope: { members: { '1': '2' }, periodId: '3' },
      oldAggregate: null,
      newAggregate: 5,
      method: 'set',
      factor: null,
      leafCount: 1,
      heldCount: 0,
      reasonCode: null,
      note: null,
    },
  };
}

const auditSubjects: Array<{ name: string; create: () => AuditStore | undefined }> = [
  { name: 'memory', create: () => new MemoryAuditStore() },
  {
    name: 'DynamoDB Local',
    create: () =>
      table === undefined ? undefined : new DynamoAuditStore(table.client, table.tableName),
  },
];

describe.each(auditSubjects)('the audit store on $name', ({ create }) => {
  it('pages newest first and writes idempotently', async (context) => {
    const store = create();
    if (store === undefined) {
      context.skip();
      return;
    }
    const items = Array.from({ length: 30 }, (_, i) => item(2 + i, 0));
    await store.putAudit(items);
    await store.putAudit([...items].reverse());
    const first = await store.queryAudit('1', '7', { limit: 20 });
    expect(first.items.map((i) => i.version)).toEqual(Array.from({ length: 20 }, (_, i) => 31 - i));
    expect(first.next).toBeDefined();
    const second = await store.queryAudit('1', '7', {
      limit: 20,
      startAfter: first.next as string,
    });
    expect(second.items).toHaveLength(10);
    expect(second.items[0]?.version).toBe(11);
    expect(second.next).toBeUndefined();
    expect(second.items[0]).toEqual(items[9]);
    expect((await store.queryAudit('1', '8', { limit: 5 })).items).toEqual([]);
  });

  it('keeps an inline change summary as bytes and a summary blob key (#231)', async (context) => {
    const store = create();
    if (store === undefined) {
      context.skip();
      return;
    }
    const inline = { ...item(40, 0), changes: new Uint8Array([1, 2, 3, 250]) };
    const blob = { ...item(40, 1), changesKey: 'audit-changes/1/000000000040-00001.bin' };
    const none = item(40, 2);
    await store.putAudit([inline, blob, none]);
    const page = await store.queryAudit('1', '7', { limit: 3 });
    const byIndex = new Map(page.items.map((found) => [found.index, found]));
    expect(new Uint8Array(byIndex.get(0)?.changes as Uint8Array)).toEqual(inline.changes);
    expect(byIndex.get(0)?.changesKey).toBeUndefined();
    expect(byIndex.get(1)?.changesKey).toBe(blob.changesKey);
    expect(byIndex.get(1)?.changes).toBeUndefined();
    expect(byIndex.get(2)).toEqual(none);
  });

  it('keeps the model log', async (context) => {
    const store = create();
    if (store === undefined) {
      context.skip();
      return;
    }
    const change = {
      user: 'a@b.c',
      entity: 'measure',
      entityId: '3',
      action: 'update' as const,
      summary: { changes: { name: { from: 'a', to: 'b' } } },
    };
    await store.putModelLog(
      [2, 3, 4].map((version) => ({
        pk: 'MODELLOG' as const,
        sk: String(version).padStart(12, '0'),
        version,
        at: version,
        change,
      })),
    );
    const page = await store.queryModelLog({ limit: 2 });
    expect(page.items.map((i) => i.version)).toEqual([4, 3]);
    expect(page.items[0]?.change).toEqual(change);
  });
});

const reasonSubjects: Array<{ name: string; create: () => ReasonStore | undefined }> = [
  { name: 'memory', create: () => new MemoryReasonStore() },
  {
    name: 'DynamoDB Local',
    create: () =>
      table === undefined ? undefined : new DynamoReasonStore(table.client, table.tableName),
  },
];

describe.each(reasonSubjects)('the reasons store on $name', ({ create }) => {
  it('writes on the revision it read and refuses a stale one', async (context) => {
    const store = create();
    if (store === undefined) {
      context.skip();
      return;
    }
    const empty = await store.load();
    expect(empty.rev).toBe(0);
    const reason = { id: '1', code: 'A', name: 'A', active: true, sortOrder: 1 };
    expect(await store.save({ reasons: [reason], nextId: 2, rev: 1 }, 0)).toBe(true);
    expect(await store.save({ reasons: [], nextId: 3, rev: 1 }, 0)).toBe(false);
    expect(await store.save({ reasons: [reason], nextId: 3, rev: 2 }, 0)).toBe(false);
    expect(await store.save({ reasons: [reason], nextId: 3, rev: 2 }, 1)).toBe(true);
    expect(await store.load()).toEqual({ reasons: [reason], nextId: 3, rev: 2 });
  });
});
