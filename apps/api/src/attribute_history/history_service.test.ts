import { HISTORY_SCAN_LIMIT, type AttributeHistoryResult, type PathStep } from '@demandpro/domain';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuditItem } from '../event_log/audit_projection';
import { MemoryAuditStore, MemoryBlobStore } from '../event_log/memory_stores';
import type { AttributeModelDocument } from '../model_document/attribute_document';
import type { OverridePort } from '../cells/document_override_service';
import { overrideRoutes } from '../cells/override_routes';
import type { ChangedCell } from './change_summary';
import { AttributeHistoryService, isSumMeasure } from './history_service';
import { auditRow, historyFixture, projectedItems, type HistoryFixture } from './test_support';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** The tree half of the routes, which a query with a path never reaches. */
const notUsed = (): Promise<never> => Promise.reject(new Error('the tree history is not used'));
const treeHistoryUnused: OverridePort = {
  listReasons: notUsed,
  createReason: notUsed,
  updateReason: notUsed,
  history: notUsed,
};

interface Setup {
  readonly f: HistoryFixture;
  readonly audit: MemoryAuditStore;
  readonly blobs: MemoryBlobStore;
  /** Swaps the model the service reads, as a model change does. */
  setDocument(document: AttributeModelDocument): void;
  /** Projects one delta entry of the given rows into the audit store. */
  commit(
    rows: { scope: Record<string, unknown>; cells: ChangedCell[] | null; measureId?: string }[],
    extra?: Partial<Parameters<typeof auditRow>[2]>,
  ): Promise<AuditItem[]>;
  history(query: Record<string, string>): Promise<{ status: number; body: AttributeHistoryResult }>;
}

async function setup(): Promise<Setup> {
  const f = historyFixture();
  const audit = new MemoryAuditStore();
  const blobs = new MemoryBlobStore();
  let document = f.document;
  let version = 1;
  const service = new AttributeHistoryService(
    {
      document: (scenarioId) => Promise.resolve(scenarioId === f.scenarioId ? document : undefined),
    },
    audit,
    blobs,
    { namesByCode: () => Promise.resolve(new Map([['PROMO', 'Promotion']])) },
  );
  app = Fastify();
  await app.register(overrideRoutes, {
    prefix: '/api',
    service: treeHistoryUnused,
    attributeHistory: service,
  });
  await app.ready();
  const instance = app;
  return {
    f,
    audit,
    blobs,
    setDocument(next) {
      document = next;
    },
    async commit(rows, extra = {}) {
      version += 1;
      const items = await projectedItems(
        f,
        blobs,
        { version, at: 1_000_000 + version * 1000, user: 'ann@example.com' },
        rows.map(({ scope, cells, measureId }) => ({
          row: auditRow(measureId ?? f.sumMeasureId, scope, extra),
          cells,
        })),
      );
      await audit.putAudit(items);
      return items;
    },
    async history(query) {
      const search = new URLSearchParams({
        scenarioId: f.scenarioId,
        measureId: f.sumMeasureId,
        periodId: f.firstWeek,
        // A row-path client always sends the path; `[]` is the All row.
        path: '[]',
        ...query,
      });
      const response = await instance.inject({
        method: 'GET',
        url: `/api/cells/history?${search.toString()}`,
      });
      return { status: response.statusCode, body: response.json() as AttributeHistoryResult };
    },
  };
}

const path = (steps: PathStep[]): string => JSON.stringify(steps);

/** 100 typed on Family = Turin in the first week, spread equally: 10 on each server type. */
function turinEdit(f: HistoryFixture, items = f.turinItems, each = 10): ChangedCell[] {
  return items.map((id) => ({ row: f.rowOf(id), week: 0, previous: null, value: each }));
}

describe('GET /cells/history on row paths (#231)', () => {
  it('shows an edit on Family = Turin in the Vendor = Altos history as +40 to this row', async () => {
    const s = await setup();
    const { f } = s;
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };
    await s.commit([{ scope: { path: [turin], periodId: f.firstWeek }, cells: turinEdit(f) }], {
      reasonCode: 'PROMO',
      note: 'launch',
    });

    const { status, body } = await s.history({ path: path([altos]) });
    expect(status).toBe(200);
    expect(body.entries).toHaveLength(1);
    const [entry] = body.entries;
    expect(entry).toMatchObject({
      user: 'ann@example.com',
      method: 'equal',
      oldAggregate: null,
      newAggregate: 100,
      leafCount: 10,
      reasonCode: 'PROMO',
      reasonName: 'Promotion',
      note: 'launch',
      sameCell: false,
      share: { change: 40, changedCells: 4 },
    });
    expect(entry?.scope.path).toEqual([
      {
        attributeId: f.family.attributeId,
        valueId: f.family.turin,
        attributeName: 'Family',
        label: 'Turin',
      },
    ]);
    expect(entry?.scope.periodId).toBe(f.firstWeek);
    expect(entry?.scope.periodName).toEqual(expect.any(String));
    expect(entry?.scope.legacy).toBeUndefined();
    expect(body.next).toBeUndefined();

    // On the row it was typed on, the share is the whole edit.
    const own = await s.history({ path: path([turin]) });
    expect(own.body.entries[0]).toMatchObject({
      sameCell: true,
      share: { change: 100, changedCells: 10 },
    });
    // A year holds the week, so its history has the edit too.
    const year = await s.history({ path: path([altos]), periodId: f.yearId });
    expect(year.body.entries[0]?.share).toEqual({ change: 40, changedCells: 4 });
    // The All row has every cell of it.
    const all = await s.history({});
    expect(all.body.entries[0]?.share).toEqual({ change: 100, changedCells: 10 });
  });

  it('does not show an edit that changed no cell of the row', async () => {
    const s = await setup();
    const { f } = s;
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    await s.commit([{ scope: { path: [turin], periodId: f.firstWeek }, cells: turinEdit(f) }]);
    // Only the Dell server types of Turin changed.
    const dellOnly = f.turinItems.slice(4);
    await s.commit([
      {
        scope: {
          path: [turin, { attributeId: f.vendor.attributeId, valueId: f.vendor.dell }],
          periodId: f.firstWeek,
        },
        cells: turinEdit(f, dellOnly, 5),
      },
    ]);
    const milan = { attributeId: f.family.attributeId, valueId: f.family.milan };
    expect((await s.history({ path: path([milan]) })).body.entries).toEqual([]);
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };
    const altosHistory = await s.history({ path: path([altos]) });
    expect(altosHistory.body.entries).toHaveLength(1);
    expect(altosHistory.body.entries[0]?.share).toEqual({ change: 40, changedCells: 4 });
    // Another week does not meet the edits.
    expect((await s.history({ path: path([altos]), periodId: f.otherWeek })).body.entries).toEqual(
      [],
    );
    // A main item that the edit did not touch.
    const milanItem = f.product.mainItems.ids.find((id) => !f.turinItems.includes(id)) as string;
    expect((await s.history({ path: path([f.mainItem(milanItem)]) })).body.entries).toEqual([]);
  });

  it('follows today’s attribute values after a main item changes vendor (D29)', async () => {
    const s = await setup();
    const { f } = s;
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };
    const dell = { attributeId: f.vendor.attributeId, valueId: f.vendor.dell };
    await s.commit([{ scope: { path: [turin], periodId: f.firstWeek }, cells: turinEdit(f) }]);
    // An edit typed on Vendor = Altos, which changed the four Altos server types.
    await s.commit([
      {
        scope: { path: [altos], periodId: f.firstWeek },
        cells: turinEdit(f, f.turinItems.slice(0, 4), 3),
      },
    ]);

    // The first Altos server type moves to Dell.
    const moved = f.turinItems[0] as string;
    const changed = structuredClone(f.document);
    const product = changed.dimensions.find((d) => d.id === f.product.id);
    if (product?.kind !== 'standard') {
      throw new Error('no product dimension');
    }
    (product.mainItems.valueIndex[f.vendor.attributeId] as Int32Array)[
      product.mainItems.ids.indexOf(moved)
    ] = 1;
    s.setDocument(changed);

    const altosHistory = await s.history({ path: path([altos]) });
    expect(altosHistory.body.entries.map((entry) => entry.share)).toEqual([
      { change: 9, changedCells: 3 },
      { change: 30, changedCells: 3 },
    ]);
    // The moved server type takes both edits with it, even the one typed on Vendor = Altos.
    const dellHistory = await s.history({ path: path([dell]) });
    expect(dellHistory.body.entries.map((entry) => entry.share)).toEqual([
      { change: 3, changedCells: 1 },
      { change: 70, changedCells: 7 },
    ]);
    const itemHistory = await s.history({ path: path([f.mainItem(moved)]) });
    expect(itemHistory.body.entries.map((entry) => entry.share)).toEqual([
      { change: 3, changedCells: 1 },
      { change: 10, changedCells: 1 },
    ]);
  });

  it('counts changed cells for a measure that does not add up', async () => {
    const s = await setup();
    const { f } = s;
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    await s.commit([
      {
        scope: { path: [turin], periodId: f.firstWeek },
        cells: turinEdit(f),
        measureId: f.averageMeasureId,
      },
    ]);
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };
    const { body } = await s.history({ path: path([altos]), measureId: f.averageMeasureId });
    expect(body.entries[0]?.share).toEqual({ changedCells: 4 });
    expect(isSumMeasure({ aggregation: { default: 'sum' } })).toBe(true);
    expect(
      isSumMeasure({
        aggregation: { default: 'sum', overrides: [{ dimensionId: '1', rule: 'average' }] },
      }),
    ).toBe(false);
  });

  it('counts nulls as 0, and shows a null change when every cell was null', async () => {
    const s = await setup();
    const { f } = s;
    const [a, b] = f.turinItems as [string, string];
    const scope = { path: [], periodId: f.firstWeek };
    await s.commit([
      {
        scope,
        cells: [
          { row: f.rowOf(a), week: 0, previous: 6, value: null },
          { row: f.rowOf(b), week: 0, previous: null, value: 2 },
        ],
      },
    ]);
    await s.commit([{ scope, cells: [{ row: f.rowOf(a), week: 0, previous: null, value: null }] }]);
    const { body } = await s.history({});
    expect(body.entries.map((entry) => entry.share)).toEqual([
      { change: null, changedCells: 1 },
      { change: -4, changedCells: 2 },
    ]);
  });

  it('reads a summary kept under audit-changes/, and shows a row whose summary is lost without a share', async () => {
    const s = await setup();
    const { f } = s;
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    const [item] = await s.commit([
      { scope: { path: [turin], periodId: f.firstWeek }, cells: turinEdit(f) },
    ]);
    const key = 'audit-changes/x/000000000002-00000.bin';
    await s.blobs.putIfAbsent(key, item?.changes as Uint8Array);
    const rest: AuditItem = { ...(item as AuditItem) };
    delete (rest as { changes?: Uint8Array }).changes;
    await s.audit.putAudit([{ ...rest, changesKey: key }]);
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };
    expect((await s.history({ path: path([altos]) })).body.entries[0]?.share).toEqual({
      change: 40,
      changedCells: 4,
    });

    await s.audit.putAudit([{ ...rest, changesKey: 'audit-changes/x/missing.bin' }]);
    const lost = await s.history({ path: path([altos]) });
    expect(lost.body.entries).toHaveLength(1);
    expect(lost.body.entries[0]?.share).toBeUndefined();
    // Without a summary the overlap test decides: Milan rules the edit on Turin out.
    const milan = { attributeId: f.family.attributeId, valueId: f.family.milan };
    expect((await s.history({ path: path([milan]) })).body.entries).toEqual([]);
  });

  it('shows holds by their scope, with no share', async () => {
    const s = await setup();
    const { f } = s;
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    await s.commit([{ scope: { path: [turin], periodId: f.firstWeek }, cells: null }], {
      method: 'hold',
      newAggregate: null,
    });
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };
    const { body } = await s.history({ path: path([altos]) });
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]?.method).toBe('hold');
    expect(body.entries[0]?.share).toBeUndefined();
    const milan = { attributeId: f.family.attributeId, valueId: f.family.milan };
    expect((await s.history({ path: path([milan]) })).body.entries).toEqual([]);
  });

  it('resolves rows written before the conversion through legacyScopes, with no share', async () => {
    const s = await setup();
    const { f } = s;
    const legacy = f.document.legacyScopes.find((scope) =>
      scope.path.some(
        (step) => step.attributeId === f.family.attributeId && step.valueId === f.family.turin,
      ),
    );
    expect(legacy).toBeDefined();
    await s.commit([
      {
        scope: {
          members: { [legacy?.dimensionId as string]: legacy?.memberId },
          periodId: f.firstWeek,
        },
        cells: null,
      },
    ]);
    // A leaf member became a main item with the same id.
    const leaf = f.turinItems[5] as string;
    await s.commit([
      { scope: { members: { [f.product.id]: leaf }, periodId: f.firstWeek }, cells: null },
    ]);
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };
    const turinHistory = await s.history({ path: path([turin]) });
    expect(turinHistory.body.entries).toHaveLength(2);
    expect(turinHistory.body.entries.every((entry) => entry.scope.legacy === true)).toBe(true);
    expect(turinHistory.body.entries.every((entry) => entry.share === undefined)).toBe(true);
    expect(
      turinHistory.body.entries[1]?.scope.path.find(
        (step) => step.attributeId === f.family.attributeId,
      )?.label,
    ).toBe('Turin');
    // On the path the old member became, the edit is on this very cell.
    const own = await s.history({ path: path(legacy?.path ?? []) });
    expect(own.body.entries.find((entry) => entry.sameCell)).toBeDefined();
    // The leaf is a Dell server type today, so the Altos row has only the family edit.
    const altosHistory = await s.history({ path: path([altos]) });
    expect(altosHistory.body.entries).toHaveLength(1);
    const milan = { attributeId: f.family.attributeId, valueId: f.family.milan };
    expect((await s.history({ path: path([milan]) })).body.entries).toEqual([]);
  });

  it(`scans at most ${String(HISTORY_SCAN_LIMIT)} audit rows a page and continues from the cursor`, async () => {
    const s = await setup();
    const { f } = s;
    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    const milan = { attributeId: f.family.attributeId, valueId: f.family.milan };
    const milanItem = f.product.mainItems.ids.find((id) => !f.turinItems.includes(id)) as string;
    // The oldest edit is the one the Altos row wants; 600 unrelated Milan edits follow it.
    await s.commit([{ scope: { path: [turin], periodId: f.firstWeek }, cells: turinEdit(f) }]);
    const unrelated: AuditItem[] = [];
    for (let at = 0; at < 600; at += 1) {
      unrelated.push(
        ...(await projectedItems(f, s.blobs, { version: 100 + at, at: 5_000_000 + at }, [
          {
            row: auditRow(f.sumMeasureId, { path: [milan], periodId: f.firstWeek }),
            cells: [{ row: f.rowOf(milanItem), week: 0, previous: null, value: at }],
          },
        ])),
      );
    }
    await s.audit.putAudit(unrelated);
    const altos = { attributeId: f.vendor.attributeId, valueId: f.vendor.altos };

    const first = await s.history({ path: path([altos]) });
    expect(first.body.entries).toEqual([]);
    expect(first.body.next).toBeDefined();
    const second = await s.history({ path: path([altos]), cursor: first.body.next as string });
    expect(second.body.entries).toHaveLength(1);
    expect(second.body.entries[0]?.share).toEqual({ change: 40, changedCells: 4 });
    expect(second.body.next).toBeUndefined();

    // A full page of entries stops early too, with a cursor to the rest.
    const milanFirst = await s.history({ path: path([milan]), limit: '2' });
    expect(milanFirst.body.entries).toHaveLength(2);
    expect(milanFirst.body.entries[0]?.share).toEqual({ change: 599, changedCells: 1 });
    const milanNext = await s.history({
      path: path([milan]),
      limit: '2',
      cursor: milanFirst.body.next as string,
    });
    expect(milanNext.body.entries.map((entry) => entry.share)).toEqual([
      { change: 597, changedCells: 1 },
      { change: 596, changedCells: 1 },
    ]);
  });

  it('answers 400 and 404 for queries it cannot read', async () => {
    const s = await setup();
    const { f } = s;
    expect((await s.history({ scenarioId: '999' })).status).toBe(404);
    expect((await s.history({ measureId: '999' })).status).toBe(404);
    expect((await s.history({ periodId: '999' })).status).toBe(400);
    expect((await s.history({ cursor: 'nope' })).status).toBe(400);
    expect((await s.history({ path: 'not json' })).status).toBe(400);
    const invalid = await s.history({
      path: path([{ attributeId: f.family.attributeId, valueId: 'no-such-value' }]),
    });
    expect(invalid.status).toBe(400);
    expect((invalid.body as unknown as { error: { code: string } }).error.code).toBe(
      'invalid_path',
    );
  });
});
