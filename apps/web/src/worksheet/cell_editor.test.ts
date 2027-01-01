import {
  EditRejectionReasonSchema,
  type AttributeCellEditRequest,
  type CellEditResult,
} from '@demandpro/domain';
import type { MeasureRowOfPath } from '@demandpro/hierarchy';
import { describe, expect, it, vi } from 'vitest';
import {
  CATEGORY_ID,
  INTERSECTIONS,
  ITEM_ID,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  answerCells,
  lastValueOf,
} from './api_fixtures';
import {
  EDIT_REJECTION_MESSAGES,
  EDIT_REQUEST_FAILED,
  addressKey,
  isAggregateRow,
} from './cell_editor';
import { createWorksheetRuntime } from './runtime';
import { createMemoryStorage } from './storage';

const applied = (leafCount = 1, heldCount = 0) => ({
  index: 0,
  method: 'set' as const,
  leafCount,
  heldCount,
  resultingValue: null,
});

type EditCall = (request: AttributeCellEditRequest) => Promise<CellEditResult>;

const LAPTOPS = [{ attributeId: CATEGORY_ID, valueId: 'c-laptops' }];

/**
 * A runtime on the fixture with Laptops expanded: Laptop A and Laptop B are item rows (leaves),
 * Desktops stays collapsed, so its measure row is an aggregate.
 */
async function setup(
  cellsEdit: EditCall,
  values: Record<string, number | null> = {},
  closedPeriods: readonly string[] = [],
) {
  const store = { scenario: 9, overrides: values };
  const cellsQuery = vi.fn((query: Parameters<typeof answerCells>[0]) => {
    const result = answerCells(query);
    return Promise.resolve({
      ...result,
      versions: { model: 4, scenario: store.scenario },
      lockedPeriods: query.periodIds.filter((id) => closedPeriods.includes(id)),
      values: result.values.map((row, r) =>
        row.map((measure) =>
          measure.map((value, p) => {
            const key = `${lastValueOf(query.rows[r]?.path ?? [])}|${query.periodIds[p]}`;
            return key in store.overrides ? (store.overrides[key] ?? null) : value;
          }),
        ),
      ),
      meta: result.meta.map((row) => row.map(() => ({ editable: true }))),
    });
  });
  const edit = vi.fn(cellsEdit);
  const runtime = createWorksheetRuntime({
    worksheet: WORKSHEET_FIXTURE,
    model: MODEL,
    members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
    time: TIME_MEMBERS,
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: { cellsQuery, versions: vi.fn() },
    storage: createMemoryStorage(),
    editApi: { cellsEdit: edit },
    locale: 'en-US',
  });
  runtime.controller.toggleRow(LAPTOPS);
  const model = runtime.controller.getViewModel();
  await runtime.cache.request({
    scenarioId: model.scenarioId,
    rows: model.rows,
    columns: model.columns,
  });
  const row = (valueId: string): MeasureRowOfPath =>
    model.rows.find(
      (candidate): candidate is MeasureRowOfPath =>
        candidate.kind === 'measure' && lastValueOf(candidate.path) === valueId,
    ) as MeasureRowOfPath;
  const address = (valueId: string, periodId: string) => ({
    rowKey: row(valueId).key,
    columnKey: model.columns.find((column) => column.periodId === periodId)?.key as string,
  });
  const editor = runtime.editor!;
  const type = (cell: ReturnType<typeof address>, text: string) => {
    expect(editor.begin(cell)).toBe(true);
    runtime.interaction.getState().updateDraft(text);
  };
  return { runtime, editor, edit, cellsQuery, address, type, store, row };
}

describe('isAggregateRow', () => {
  const mainItems = new Map([
    [PRODUCT_ID, ITEM_ID],
    ['dim-site', 'a-site'],
  ]);
  const item = { attributeId: ITEM_ID, valueId: 'p-a' };
  const site = { attributeId: 'a-site', valueId: 's1' };

  it('is a leaf only when every cube dimension has its main item on the path', () => {
    expect(isAggregateRow({ path: [...LAPTOPS, item] }, [PRODUCT_ID], mainItems)).toBe(false);
    expect(isAggregateRow({ path: [item, site] }, [PRODUCT_ID, 'dim-site'], mainItems)).toBe(false);
  });

  it('is an aggregate for a group above the main item, the All row, or a dimension off the rows', () => {
    expect(isAggregateRow({ path: LAPTOPS }, [PRODUCT_ID], mainItems)).toBe(true);
    expect(isAggregateRow({ path: [] }, [PRODUCT_ID], mainItems)).toBe(true);
    expect(isAggregateRow({ path: [item] }, [PRODUCT_ID, 'dim-site'], mainItems)).toBe(true);
    expect(isAggregateRow({ path: [item] }, [PRODUCT_ID, 'dim-unknown'], mainItems)).toBe(true);
  });
});

describe('CellEditor', () => {
  it('has no editor when the runtime is built without an edit API', () => {
    const runtime = createWorksheetRuntime({
      worksheet: WORKSHEET_FIXTURE,
      model: MODEL,
      members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
      time: TIME_MEMBERS,
      intersections: new Map([['cube-demand', INTERSECTIONS]]),
      fetcher: { cellsQuery: vi.fn(), versions: vi.fn() },
      storage: createMemoryStorage(),
    });
    expect(runtime.editor).toBeUndefined();
  });

  it('opens on the current value, selected, or on the typed character', async () => {
    const { runtime, editor, address } = await setup(() => Promise.reject(new Error('unused')));
    const cell = address('p-a', 'q1');
    expect(editor.begin(cell)).toBe(true);
    expect(runtime.interaction.getState().edit).toEqual({
      cell,
      draft: '100',
      selectAll: true,
    });
    expect(editor.begin(cell, '7')).toBe(true);
    expect(runtime.interaction.getState().edit).toMatchObject({ draft: '7', selectAll: false });
    editor.cancel();
    expect(runtime.interaction.getState().edit).toBeUndefined();
  });

  it('does not open on a read-only cell, or a cell that is not loaded', async () => {
    const { editor, address, runtime } = await setup(() => Promise.reject(new Error('unused')));
    const cell = address('p-a', 'q1');
    expect(editor.begin({ ...cell, columnKey: 'missing' })).toBe(false);
    // Make the cell read-only by reloading it with that metadata.
    runtime.cache.clear();
    expect(editor.begin(cell)).toBe(false);
  });

  it('blocks a cell of a closed period up front: no editor, no typed start, no request (D13)', async () => {
    const { runtime, editor, edit, address } = await setup(
      () => Promise.reject(new Error('unused')),
      {},
      ['q1'],
    );
    const closed = address('p-a', 'q1');
    const open = address('p-a', 'q2');
    expect(editor.canEdit(closed)).toBe(false);
    expect(editor.begin(closed)).toBe(false);
    expect(editor.begin(closed, '5')).toBe(false);
    expect(runtime.interaction.getState().edit).toBeUndefined();
    expect(edit).not.toHaveBeenCalled();
    // The open period of the same row still opens.
    expect(editor.canEdit(open)).toBe(true);
    expect(editor.begin(open)).toBe(true);
  });

  it('blocks a group row in a closed period too, and leaves it editable in the open ones', async () => {
    // Only periods the server lists as fully closed block; a parent period with some open
    // weeks is not listed, so its cells stay editable and the server spreads over the open weeks.
    const { editor, address } = await setup(() => Promise.reject(new Error('unused')), {}, ['q1']);
    expect(editor.canEdit(address('c-desktops', 'q1'))).toBe(false);
    expect(editor.canEdit(address('c-desktops', 'q2'))).toBe(true);
  });

  it('saves a leaf edit at once, shows it optimistically, then refetches the changed cells', async () => {
    let finish: (result: CellEditResult) => void = () => undefined;
    const { runtime, editor, edit, address, type, store, cellsQuery, row } = await setup(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const cell = address('p-a', 'q1');
    type(cell, '350');
    const saving = editor.commit();
    await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
    expect(runtime.interaction.getState().edit).toBeUndefined();
    expect(editor.session.getState().pending[addressKey(cell)]).toEqual({ value: 350 });
    const request = edit.mock.calls[0]?.[0] as AttributeCellEditRequest;
    expect(request).toEqual({
      scenarioId: 's-plan',
      worksheetId: '21',
      edits: [
        {
          path: [...LAPTOPS, { attributeId: ITEM_ID, valueId: 'p-a' }],
          measureId: 'm-units',
          periodId: 'q1',
          value: 350,
          expectedValue: 100,
        },
      ],
    });
    store.scenario = 10;
    store.overrides['p-a|q1'] = 350;
    finish({
      versions: { model: 4, scenario: 10 },
      applied: [applied()],
      rejected: [],
    });
    await saving;
    expect(editor.session.getState().pending).toEqual({});
    expect(runtime.cache.getCell('s-plan', row('p-a').path, 'm-units', 'q1')?.value).toBe(350);
    // The edit's own version bump did not clear the whole scenario: only the cells that may
    // share an item with Laptop A were fetched again, not Laptop B's or the Desktops'.
    const queried = cellsQuery.mock.calls
      .slice(1)
      .flatMap(([query]) => query.rows.map((r) => lastValueOf(r.path)));
    expect(queried).toEqual(['p-a']);
    runtime.dispose();
  });

  it('ignores a draft that did not change the value, and clears a cell with an empty draft', async () => {
    const { editor, edit, address, type, runtime } = await setup(() =>
      Promise.resolve({
        versions: { model: 4, scenario: 10 },
        applied: [applied()],
        rejected: [],
      }),
    );
    const cell = address('p-a', 'q1');
    type(cell, '100');
    await editor.commit();
    expect(edit).not.toHaveBeenCalled();
    type(cell, '');
    await editor.commit();
    expect(edit.mock.calls[0]?.[0].edits[0]).toMatchObject({ value: null, expectedValue: 100 });
    runtime.dispose();
  });

  it('keeps the editor open with a message for text that is not a number', async () => {
    const { editor, edit, address, type, runtime } = await setup(() =>
      Promise.reject(new Error('unused')),
    );
    const cell = address('p-a', 'q1');
    type(cell, 'abc');
    await editor.commit();
    expect(edit).not.toHaveBeenCalled();
    expect(runtime.interaction.getState().edit?.cell).toEqual(cell);
    expect(editor.session.getState().draftError).toEqual({
      cell,
      message: expect.stringMatching(/^Enter a number/),
    });
    // Leaving the editor with invalid text closes it without saving.
    await editor.commit({ leaving: true });
    expect(runtime.interaction.getState().edit).toBeUndefined();
    expect(editor.session.getState().draftError).toBeUndefined();
  });

  it('asks for confirmation with the leaf count before saving an aggregate edit', async () => {
    const { editor, edit, address, type, runtime } = await setup((request) =>
      Promise.resolve({
        versions: { model: 4, scenario: request.dryRun === true ? 9 : 10 },
        applied: [applied(26, 3)],
        rejected: [],
      }),
    );
    const cell = address('c-desktops', 'q1');
    type(cell, '150');
    await editor.commit();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].dryRun).toBe(true);
    expect(editor.session.getState().confirmation).toEqual({
      cell,
      value: 150,
      leafCount: 26,
      heldCount: 3,
    });
    expect(editor.session.getState().pending[addressKey(cell)]).toEqual({ value: 150 });

    await editor.confirm();
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit.mock.calls[1]?.[0].dryRun).toBeUndefined();
    expect(editor.session.getState().confirmation).toBeUndefined();
    expect(editor.session.getState().pending).toEqual({});
    runtime.dispose();
  });

  it('drops an aggregate edit the user declines, without saving it', async () => {
    const { editor, edit, address, type, runtime } = await setup(() =>
      Promise.resolve({ versions: { model: 4, scenario: 9 }, applied: [applied(4)], rejected: [] }),
    );
    const cell = address('c-desktops', 'q1');
    type(cell, '150');
    await editor.commit();
    editor.decline();
    expect(editor.session.getState().confirmation).toBeUndefined();
    expect(editor.session.getState().pending).toEqual({});
    expect(edit).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('saves aggregate edits at once after the confirmation is turned off for the session', async () => {
    const { editor, edit, address, type, runtime } = await setup(() =>
      Promise.resolve({
        versions: { model: 4, scenario: 10 },
        applied: [applied(4)],
        rejected: [],
      }),
    );
    editor.setConfirmAggregates(false);
    type(address('c-desktops', 'q1'), '150');
    await editor.commit();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].dryRun).toBeUndefined();
    expect(editor.session.getState().confirmation).toBeUndefined();
    runtime.dispose();
  });

  it('rolls the value back and says why when the server rejects the edit', async () => {
    const { editor, address, type, runtime } = await setup(() =>
      Promise.resolve({
        versions: { model: 4, scenario: 9 },
        applied: [],
        rejected: [{ index: 0, reason: 'locked_in_scope', message: 'locked' }],
      }),
    );
    const cell = address('p-a', 'q1');
    type(cell, '350');
    await editor.commit();
    const state = editor.session.getState();
    expect(state.pending).toEqual({});
    expect(state.rejections[addressKey(cell)]).toEqual({
      reason: 'locked_in_scope',
      message: EDIT_REJECTION_MESSAGES.locked_in_scope,
      attempted: 350,
    });
    editor.dismiss(cell);
    expect(editor.session.getState().rejections).toEqual({});
    runtime.dispose();
  });

  it('has a message for every rejection reason, and keeps the server text for a validation error', async () => {
    for (const reason of EditRejectionReasonSchema.options) {
      expect(EDIT_REJECTION_MESSAGES[reason]).toMatch(/\S/);
    }
    const { editor, address, type, runtime } = await setup(() =>
      Promise.resolve({
        versions: { model: 4, scenario: 9 },
        applied: [],
        rejected: [{ index: 0, reason: 'validation', message: 'Units must be at least 0' }],
      }),
    );
    const cell = address('p-a', 'q1');
    type(cell, '-5');
    await editor.commit();
    expect(editor.session.getState().rejections[addressKey(cell)]?.message).toBe(
      'Units must be at least 0',
    );
    runtime.dispose();
  });

  it('shows the current value on a conflict and retries against it', async () => {
    const calls: AttributeCellEditRequest[] = [];
    const { editor, address, type, runtime, store } = await setup((request) => {
      calls.push(request);
      return Promise.resolve(
        calls.length === 1
          ? {
              versions: { model: 4, scenario: 9 },
              applied: [],
              rejected: [{ index: 0, reason: 'conflict', currentValue: 320, message: 'changed' }],
            }
          : { versions: { model: 4, scenario: 10 }, applied: [applied()], rejected: [] },
      );
    });
    const cell = address('p-a', 'q1');
    type(cell, '350');
    await editor.commit();
    expect(editor.session.getState().rejections[addressKey(cell)]).toMatchObject({
      reason: 'conflict',
      currentValue: 320,
      attempted: 350,
    });
    store.scenario = 10;
    await editor.retry(cell);
    expect(calls[1]?.edits[0]).toMatchObject({ value: 350, expectedValue: 320 });
    expect(editor.session.getState().rejections).toEqual({});
    expect(editor.session.getState().pending).toEqual({});
    runtime.dispose();
  });

  it('rolls back with a retry message when the request fails', async () => {
    const { editor, address, type, runtime } = await setup(() =>
      Promise.reject(new Error('offline')),
    );
    const cell = address('p-a', 'q1');
    type(cell, '350');
    await editor.commit();
    expect(editor.session.getState().rejections[addressKey(cell)]).toEqual({
      reason: 'request_failed',
      message: EDIT_REQUEST_FAILED,
      attempted: 350,
    });
    expect(editor.session.getState().pending).toEqual({});
    runtime.dispose();
  });

  it('saves edits in the order they were made', async () => {
    const order: Array<number | null> = [];
    const releases: Array<() => void> = [];
    const { editor, address, type, runtime } = await setup((request) => {
      order.push(request.edits[0]?.value ?? null);
      return new Promise((resolve) =>
        releases.push(() =>
          resolve({ versions: { model: 4, scenario: 10 }, applied: [applied()], rejected: [] }),
        ),
      );
    });
    type(address('p-a', 'q1'), '1');
    const first = editor.commit();
    type(address('p-a', 'q2'), '2');
    const second = editor.commit();
    await vi.waitFor(() => expect(order).toEqual([1]));
    releases[0]?.();
    await vi.waitFor(() => expect(order).toEqual([1, 2]));
    releases[1]?.();
    await Promise.all([first, second]);
    runtime.dispose();
  });
});
