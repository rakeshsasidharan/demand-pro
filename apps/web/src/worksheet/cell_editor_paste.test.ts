import type { AttributeCellEditRequest, CellEditResult } from '@demandpro/domain';
import type { MeasureRowOfPath } from '@demandpro/hierarchy';
import { describe, expect, it, vi } from 'vitest';
import {
  INTERSECTIONS,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  answerCells,
  lastValueOf,
} from './api_fixtures';
import { EDIT_REQUEST_FAILED, addressKey } from './cell_editor';
import { createWorksheetRuntime } from './runtime';
import { createMemoryStorage } from './storage';

const edited = (indexes: readonly number[]): CellEditResult => ({
  versions: { model: 4, scenario: 10 },
  applied: indexes.map((index) => ({
    index,
    method: 'set' as const,
    leafCount: 1,
    heldCount: 0,
    resultingValue: null,
  })),
  rejected: [],
});

/** The unit plan with Laptops 300 / 600 and Desktops 400 / 800; Desktops is read-only unless said. */
async function setup(
  cellsEdit: (request: AttributeCellEditRequest) => Promise<CellEditResult>,
  options: { desktopsEditable?: boolean; closedPeriods?: readonly string[] } = {},
) {
  const cellsQuery = vi.fn((query: Parameters<typeof answerCells>[0]) => {
    const result = answerCells(query);
    return Promise.resolve({
      ...result,
      lockedPeriods: query.periodIds.filter((id) => options.closedPeriods?.includes(id) === true),
      meta: result.meta.map((row, r) =>
        row.map(() =>
          lastValueOf(query.rows[r]?.path ?? []) === 'c-desktops' &&
          options.desktopsEditable !== true
            ? { editable: false, reason: 'not_spreadable' as const }
            : { editable: true },
        ),
      ),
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
  const model = runtime.controller.getViewModel();
  await runtime.cache.request({
    scenarioId: model.scenarioId,
    rows: model.rows,
    columns: model.columns,
  });
  const address = (valueId: string, periodId: string) => ({
    rowKey: (
      model.rows.find(
        (row): row is MeasureRowOfPath =>
          row.kind === 'measure' && lastValueOf(row.path) === valueId,
      ) as MeasureRowOfPath
    ).key,
    columnKey: model.columns.find((column) => column.periodId === periodId)?.key as string,
  });
  return { runtime, editor: runtime.editor!, edit, address };
}

describe('CellEditor range copy', () => {
  it('copies the selection as tab-separated raw values, row by row', async () => {
    const { runtime, editor, address } = await setup(() => Promise.reject(new Error('unused')));
    runtime.interaction.getState().selectCell(address('c-laptops', 'q1'));
    runtime.interaction.getState().extendSelection(address('c-desktops', 'q2'));
    expect(editor.copy(runtime.interaction.getState().selection)).toBe('300\t600\n400\t800');
  });

  it('copies an empty cell as empty text and a single cell as its value', async () => {
    const { runtime, editor, address } = await setup(() => Promise.reject(new Error('unused')));
    runtime.interaction.getState().selectCell(address('c-laptops', 'q2'));
    expect(editor.copy(runtime.interaction.getState().selection)).toBe('600');
    expect(editor.copy(undefined)).toBeUndefined();
  });

  it('sums the numbers of the selection and counts them', async () => {
    const { runtime, editor, address } = await setup(() => Promise.reject(new Error('unused')));
    runtime.interaction.getState().selectCell(address('c-laptops', 'q1'));
    runtime.interaction.getState().extendSelection(address('c-desktops', 'q2'));
    expect(editor.stats(runtime.interaction.getState().selection)).toEqual({
      cells: 4,
      numeric: 4,
      sum: 2100,
      loading: false,
    });
  });
});

describe('CellEditor paste', () => {
  it('sends one ordered batch, top to bottom and left to right, for the editable cells', async () => {
    const { editor, edit, address, runtime } = await setup(
      () => Promise.resolve(edited([0, 1, 2, 3])),
      {
        desktopsEditable: true,
      },
    );
    const summary = await editor.paste(address('c-laptops', 'q1'), '10\t20\n30\t40');
    expect(summary).toEqual({ applied: 4, skipped: 0, closed: 0, rejected: 0 });
    expect(edit).toHaveBeenCalledTimes(1);
    const request = edit.mock.calls[0]?.[0] as AttributeCellEditRequest;
    expect(request.dryRun).toBeUndefined();
    expect(
      request.edits.map((entry) => [entry.periodId, entry.value, entry.expectedValue]),
    ).toEqual([
      ['q1', 10, 300],
      ['q2', 20, 600],
      ['q1', 30, 400],
      ['q2', 40, 800],
    ]);
    expect(request.edits.map((entry) => lastValueOf(entry.path))).toEqual([
      'c-laptops',
      'c-laptops',
      'c-desktops',
      'c-desktops',
    ]);
    expect(editor.session.getState().pending).toEqual({});
    expect(runtime.interaction.getState().edit).toBeUndefined();
  });

  it('never sends a cell the server marks read-only, and counts it as skipped', async () => {
    const { editor, edit, address } = await setup(() => Promise.resolve(edited([0, 1])));
    const summary = await editor.paste(address('c-laptops', 'q1'), '10\t20\n30\t40');
    expect(summary).toEqual({ applied: 2, skipped: 2, closed: 0, rejected: 0 });
    const request = edit.mock.calls[0]?.[0] as AttributeCellEditRequest;
    expect(request.edits.map((entry) => lastValueOf(entry.path))).toEqual([
      'c-laptops',
      'c-laptops',
    ]);
  });

  it('skips the cells of closed periods, counts them apart, and sends the open ones (D13)', async () => {
    const { editor, edit, address } = await setup(() => Promise.resolve(edited([0])), {
      closedPeriods: ['q1'],
    });
    // Laptops q1 is closed; Laptops q2 is open; both Desktops cells are read-only, closed or not.
    const summary = await editor.paste(address('c-laptops', 'q1'), '10\t20\n30\t40');
    expect(summary).toEqual({ applied: 1, skipped: 2, closed: 1, rejected: 0 });
    const request = edit.mock.calls[0]?.[0] as AttributeCellEditRequest;
    expect(request.edits.map((entry) => [entry.periodId, entry.value])).toEqual([['q2', 20]]);
  });

  it('sends nothing when every cell of the paste is in a closed period', async () => {
    const { editor, edit, address } = await setup(() => Promise.reject(new Error('unused')), {
      closedPeriods: ['q1', 'q2'],
    });
    expect(await editor.paste(address('c-laptops', 'q1'), '10\t20')).toEqual({
      applied: 0,
      skipped: 0,
      closed: 2,
      rejected: 0,
    });
    expect(edit).not.toHaveBeenCalled();
  });

  it('skips values that are not numbers, that change nothing, or that fall outside the grid', async () => {
    const { editor, edit, address } = await setup(() => Promise.resolve(edited([0])));
    // Laptops q1 changes; q2 already holds 600; the third column and the rows below do not exist.
    const summary = await editor.paste(address('c-laptops', 'q1'), '10\t600\t5\nabc\tx\t1\n7');
    expect(summary).toEqual({ applied: 1, skipped: 6, closed: 0, rejected: 0 });
    expect((edit.mock.calls[0]?.[0] as AttributeCellEditRequest).edits).toHaveLength(1);
  });

  it('sends nothing when no value can be applied', async () => {
    const { editor, edit, address } = await setup(() => Promise.reject(new Error('unused')));
    expect(await editor.paste(address('c-desktops', 'q1'), '1\t2')).toEqual({
      applied: 0,
      skipped: 2,
      closed: 0,
      rejected: 0,
    });
    expect(await editor.paste(address('c-laptops', 'q1'), '')).toEqual({
      applied: 0,
      skipped: 0,
      closed: 0,
      rejected: 0,
    });
    expect(edit).not.toHaveBeenCalled();
  });

  it('pastes an empty value as a cleared cell', async () => {
    const { editor, edit, address } = await setup(() => Promise.resolve(edited([0])));
    await editor.paste(address('c-laptops', 'q1'), '\t');
    const request = edit.mock.calls[0]?.[0] as AttributeCellEditRequest;
    expect(request.edits[0]).toMatchObject({ value: null, expectedValue: 300 });
  });

  it('shows pasted values at once and rolls a refused one back with the reason', async () => {
    let answer: (result: CellEditResult) => void = () => undefined;
    const { editor, address } = await setup(() => new Promise((resolve) => (answer = resolve)));
    const first = address('c-laptops', 'q1');
    const second = address('c-laptops', 'q2');
    const done = editor.paste(first, '10\t20');
    await vi.waitFor(() => expect(Object.keys(editor.session.getState().pending)).toHaveLength(2));
    expect(editor.session.getState().pending[addressKey(first)]).toEqual({ value: 10 });
    answer({
      ...edited([0]),
      rejected: [{ index: 1, reason: 'conflict', message: '', currentValue: 310 }],
    });
    expect(await done).toEqual({ applied: 1, skipped: 0, closed: 0, rejected: 1 });
    const state = editor.session.getState();
    expect(state.pending).toEqual({});
    expect(state.rejections[addressKey(second)]).toMatchObject({
      reason: 'conflict',
      currentValue: 310,
      attempted: 20,
    });
    expect(state.rejections[addressKey(first)]).toBeUndefined();
  });

  it('reports every edit as rejected when the request fails', async () => {
    const { editor, address } = await setup(() => Promise.reject(new Error('offline')));
    const summary = await editor.paste(address('c-laptops', 'q1'), '10\t20');
    expect(summary).toEqual({ applied: 0, skipped: 0, closed: 0, rejected: 2 });
    const state = editor.session.getState();
    expect(state.pending).toEqual({});
    expect(Object.values(state.rejections).map((entry) => entry.message)).toEqual([
      EDIT_REQUEST_FAILED,
      EDIT_REQUEST_FAILED,
    ]);
  });

  it('waits for an edit that is already being saved, so each sees the result before it', async () => {
    const order: string[] = [];
    const { editor, address, runtime } = await setup((request) => {
      order.push(String(request.edits[0]?.value));
      return Promise.resolve(edited([0]));
    });
    const cell = address('c-laptops', 'q1');
    editor.begin(cell);
    runtime.interaction.getState().updateDraft('5');
    const saving = editor.commit();
    const pasting = editor.paste(address('c-laptops', 'q2'), '6');
    await Promise.all([saving, pasting]);
    expect(order).toEqual(['5', '6']);
  });
});
