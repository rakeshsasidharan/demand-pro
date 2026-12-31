import { describe, expect, it } from 'vitest';
import { encodeDelta } from '../cube/cell_delta';
import { auditItemsOf, projectBatch } from '../event_log/audit_projection';
import { MemoryAuditStore, MemoryBlobStore } from '../event_log/memory_stores';
import { sealBody, UnsupportedFormatError } from '../event_log/stored_format';
import { auditChangesKey, INLINE_SUMMARY_BYTES, type ChangedCell } from './change_summary';
import { auditRow, historyFixture, projectedItems } from './test_support';

/** Changed cells whose encoded summary is far past 64 KiB: random values do not compress. */
function manyCells(rowCount: number, weekCount: number, passes = 6): ChangedCell[] {
  const cells: ChangedCell[] = [];
  let seed = 7;
  const next = (): number => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  for (let pass = 0; pass < passes; pass += 1) {
    for (let row = 0; row < rowCount; row += 1) {
      for (let week = 0; week < weekCount; week += 1) {
        cells.push({ row, week, previous: next(), value: next() });
      }
    }
  }
  return cells;
}

describe('the projection consumer keeps each audit row’s change summary (#231)', () => {
  it('inlines a small summary in the audit item', async () => {
    const f = historyFixture();
    const blobs = new MemoryBlobStore();
    const scope = { path: [], periodId: f.firstWeek };
    const items = await projectedItems(f, blobs, { version: 3, at: 1000 }, [
      {
        row: auditRow(f.sumMeasureId, scope),
        cells: [{ row: 0, week: 0, previous: null, value: 4 }],
      },
      { row: auditRow(f.sumMeasureId, scope, { method: 'hold' }), cells: null },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]?.changes?.byteLength).toBeGreaterThan(0);
    expect(items[0]?.changesKey).toBeUndefined();
    expect(items[1]?.changes).toBeUndefined();
    expect(items[1]?.changesKey).toBeUndefined();
    expect(blobs.keys().filter((key) => key.startsWith('audit-changes/'))).toEqual([]);
  });

  it('writes a large summary to its blob under audit-changes/, once', async () => {
    const f = historyFixture();
    const blobs = new MemoryBlobStore();
    const scope = { path: [], periodId: f.yearId };
    const rows = [
      {
        row: auditRow(f.sumMeasureId, scope),
        cells: manyCells(f.structure.rowCount, f.structure.weekCount),
      },
    ];
    const items = await projectedItems(f, blobs, { version: 9, at: 2000 }, rows);
    const key = auditChangesKey(f.scenarioId, 9, 0);
    expect(items[0]?.changesKey).toBe(key);
    expect(items[0]?.changes).toBeUndefined();
    const stored = await blobs.get(key);
    expect(stored?.byteLength).toBeGreaterThan(INLINE_SUMMARY_BYTES);

    // A replay finds the blob and writes the same item again.
    const again = await projectedItems(f, blobs, { version: 9, at: 2000 }, rows);
    expect(again).toEqual(items);
    expect(blobs.keys().filter((k) => k.startsWith('audit-changes/'))).toEqual([key]);
  });

  it('projects the same batch twice to the same items', async () => {
    const f = historyFixture();
    const blobs = new MemoryBlobStore();
    const store = new MemoryAuditStore();
    const payload = sealBody(
      encodeDelta({
        source: 'ui',
        cubes: [],
        audit: [auditRow(f.sumMeasureId, { path: [], periodId: f.firstWeek })],
        effects: [],
        summaries: [new Uint8Array([9, 9, 9])],
      }),
      2,
    );
    const entry = {
      scenarioId: f.scenarioId,
      version: 4,
      commitId: 'c4',
      attempt: 1,
      epoch: 1,
      kind: 'delta' as const,
      at: 5000,
      payload,
    };
    const records = [{ sequenceNumber: '1', entry }];
    expect((await projectBatch(records, store, blobs)).failed).toEqual([]);
    const first = await store.queryAudit(f.scenarioId, f.sumMeasureId, { limit: 10 });
    expect((await projectBatch(records, store, blobs)).failed).toEqual([]);
    const second = await store.queryAudit(f.scenarioId, f.sumMeasureId, { limit: 10 });
    expect(second).toEqual(first);
    expect(first.items).toHaveLength(1);
    expect([...(first.items[0]?.changes ?? [])]).toEqual([9, 9, 9]);
  });

  it('still reads format 1 deltas, which carry no summaries', async () => {
    const f = historyFixture();
    const entry = {
      scenarioId: f.scenarioId,
      version: 2,
      commitId: 'c2',
      attempt: 1,
      epoch: 1,
      kind: 'delta' as const,
      at: 10,
      payload: sealBody(
        encodeDelta({
          source: 'ui',
          cubes: [],
          audit: [auditRow(f.sumMeasureId, { members: {}, periodId: f.firstWeek })],
          effects: [],
        }),
        1,
      ),
    };
    const items = await auditItemsOf(entry, new MemoryBlobStore());
    expect(items).toHaveLength(1);
    expect(items[0]?.changes).toBeUndefined();
    expect(items[0]?.changesKey).toBeUndefined();
    // A reader on the previous policy refuses format 2, as the two-release step expects.
    await expect(
      auditItemsOf({ ...entry, payload: sealBody(new Uint8Array([1]), 2) }, new MemoryBlobStore(), {
        current: 1,
      }),
    ).rejects.toThrow(UnsupportedFormatError);
  });
});
