import {
  EditRejectionReasonSchema,
  type CellEditRequest,
  type CellEditResult,
} from '@demandpro/domain';
import type { MeasureRow } from '@demandpro/hierarchy';
import { describe, expect, it, vi } from 'vitest';
import {
  INTERSECTIONS,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_ID,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  answerCells,
} from './api_fixtures';
import { EDIT_REJECTION_MESSAGES, EDIT_REQUEST_FAILED, addressKey } from './cell_editor';
import { createWorksheetRuntime } from './runtime';
import { createMemoryStorage } from './storage';

const applied = (leafCount = 1, heldCount = 0) => ({
  index: 0,
  method: 'set' as const,
  leafCount,
  heldCount,
  resultingValue: null,
});

type EditCall = (request: CellEditRequest) => Promise<CellEditResult>;

async function setup(cellsEdit: EditCall, values: Record<string, number | null> = {}) {
  const store = { scenario: 9, overrides: values };
  const cellsQuery = vi.fn((query: Parameters<typeof answerCells>[0]) => {
    const result = answerCells(query);
    return Promise.resolve({
      ...result,
      versions: { model: 4, scenario: store.scenario },
      values: result.values.map((row, r) =>
        row.map((measure) =>
          measure.map((value, p) => {
            const key = `${query.rows[r]?.members[PRODUCT_ID]}|${query.periodIds[p]}`;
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
    members: new Map([
      [PRODUCT_ID, PRODUCT_MEMBERS],
      [TIME_ID, TIME_MEMBERS],
    ]),
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: { cellsQuery, versions: vi.fn() },
    storage: createMemoryStorage(),
    editApi: { cellsEdit: edit },
    locale: 'en-US',
  });
  const model = runtime.controller.getViewModel();
  await runtime.cache.request({
    scenarioId: model.scenarioId,
    slicers: model.slicers,
    rows: model.rows,
    columns: model.columns,
  });
  const row = (memberId: string): MeasureRow =>
    model.rows.find(
      (candidate): candidate is MeasureRow =>
        candidate.kind === 'measure' && candidate.path.at(-1)?.memberId === memberId,
    ) as MeasureRow;
  const address = (memberId: string, periodId: string) => ({
    rowKey: row(memberId).key,
    columnKey: model.columns.find((column) => column.periodId === periodId)?.key as string,
  });
  const editor = runtime.editor!;
  const type = (cell: ReturnType<typeof address>, text: string) => {
    expect(editor.begin(cell)).toBe(true);
    runtime.interaction.getState().updateDraft(text);
  };
  return { runtime, editor, edit, cellsQuery, address, type, store };
}

describe('CellEditor', () => {
  it('has no editor when the runtime is built without an edit API', () => {
    const runtime = createWorksheetRuntime({
      worksheet: WORKSHEET_FIXTURE,
      model: MODEL,
      members: new Map([
        [PRODUCT_ID, PRODUCT_MEMBERS],
        [TIME_ID, TIME_MEMBERS],
      ]),
      intersections: new Map([['cube-demand', INTERSECTIONS]]),
      fetcher: { cellsQuery: vi.fn(), versions: vi.fn() },
      storage: createMemoryStorage(),
    });
    expect(runtime.editor).toBeUndefined();
  });

  it('opens on the current value, selected, or on the typed character', async () => {
    const { runtime, editor, address } = await setup(() => Promise.reject(new Error('unused')));
    const cell = address('p-desktops', 'q1');
    expect(editor.begin(cell)).toBe(true);
    expect(runtime.interaction.getState().edit).toEqual({
      cell,
      draft: '400',
      selectAll: true,
    });
    expect(editor.begin(cell, '7')).toBe(true);
    expect(runtime.interaction.getState().edit).toMatchObject({ draft: '7', selectAll: false });
    editor.cancel();
    expect(runtime.interaction.getState().edit).toBeUndefined();
  });

  it('does not open on a read-only cell, or a cell that is not loaded', async () => {
    const { editor, address, runtime } = await setup(() => Promise.reject(new Error('unused')));
    const cell = address('p-desktops', 'q1');
    expect(editor.begin({ ...cell, columnKey: 'missing' })).toBe(false);
    // Make the cell read-only by reloading it with that metadata.
    runtime.cache.clear();
    expect(editor.begin(cell)).toBe(false);
  });

  it('saves a leaf edit at once, shows it optimistically, then refetches the changed cells', async () => {
    let finish: (result: CellEditResult) => void = () => undefined;
    const { runtime, editor, edit, address, type, store, cellsQuery } = await setup(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const cell = address('p-desktops', 'q1');
    type(cell, '350');
    const saving = editor.commit();
    await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
    expect(runtime.interaction.getState().edit).toBeUndefined();
    expect(editor.session.getState().pending[addressKey(cell)]).toEqual({ value: 350 });
    const request = edit.mock.calls[0]?.[0] as CellEditRequest;
    expect(request).toEqual({
      scenarioId: 's-plan',
      worksheetId: '21',
      edits: [
        {
          members: { [PRODUCT_ID]: 'p-desktops' },
          measureId: 'm-units',
          periodId: 'q1',
          value: 350,
          expectedValue: 400,
        },
      ],
    });
    store.scenario = 10;
    store.overrides['p-desktops|q1'] = 350;
    finish({
      versions: { model: 4, scenario: 10 },
      applied: [applied()],
      rejected: [],
    });
    await saving;
    expect(editor.session.getState().pending).toEqual({});
    const model = runtime.controller.getViewModel();
    expect(
      runtime.cache.getCell(
        's-plan',
        model.slicers,
        (model.rows.find((r) => r.key === cell.rowKey) as MeasureRow).path,
        'm-units',
        'q1',
      )?.value,
    ).toBe(350);
    // The edit's own version bump did not clear the whole scenario: other cells stayed cached.
    const queried = cellsQuery.mock.calls
      .slice(1)
      .flatMap(([query]) => query.rows.map((row) => row.members[PRODUCT_ID]));
    expect(queried.length).toBeGreaterThan(0);
    expect(queried).not.toContain('p-laptops');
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
    const cell = address('p-desktops', 'q1');
    type(cell, '400');
    await editor.commit();
    expect(edit).not.toHaveBeenCalled();
    type(cell, '');
    await editor.commit();
    expect(edit.mock.calls[0]?.[0].edits[0]).toMatchObject({ value: null, expectedValue: 400 });
    runtime.dispose();
  });

  it('keeps the editor open with a message for text that is not a number', async () => {
    const { editor, edit, address, type, runtime } = await setup(() =>
      Promise.reject(new Error('unused')),
    );
    const cell = address('p-desktops', 'q1');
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
    const cell = address('p-laptops', 'q1');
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
    const cell = address('p-laptops', 'q1');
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
    type(address('p-laptops', 'q1'), '150');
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
    const cell = address('p-desktops', 'q1');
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
    const cell = address('p-desktops', 'q1');
    type(cell, '-5');
    await editor.commit();
    expect(editor.session.getState().rejections[addressKey(cell)]?.message).toBe(
      'Units must be at least 0',
    );
    runtime.dispose();
  });

  it('shows the current value on a conflict and retries against it', async () => {
    const calls: CellEditRequest[] = [];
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
    const cell = address('p-desktops', 'q1');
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
    const cell = address('p-desktops', 'q1');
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
    type(address('p-desktops', 'q1'), '1');
    const first = editor.commit();
    type(address('p-desktops', 'q2'), '2');
    const second = editor.commit();
    await vi.waitFor(() => expect(order).toEqual([1]));
    releases[0]?.();
    await vi.waitFor(() => expect(order).toEqual([1, 2]));
    releases[1]?.();
    await Promise.all([first, second]);
    runtime.dispose();
  });
});
