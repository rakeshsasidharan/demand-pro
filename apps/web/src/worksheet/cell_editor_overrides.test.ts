import type {
  AttributeCellEditRequest,
  AttributeHoldRequest,
  CellEditResult,
  HoldResult,
  OverrideReason,
} from '@demandpro/domain';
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
import { addressKey, reachesReasonThreshold } from './cell_editor';
import {
  FLAG_ALL_HELD,
  FLAG_ALL_OVERRIDDEN,
  FLAG_SOME_HELD,
  FLAG_SOME_OVERRIDDEN,
} from './cell_flags';
import { createWorksheetRuntime } from './runtime';
import { createMemoryStorage } from './storage';

const LAPTOPS = [{ attributeId: 'a-category', valueId: 'c-laptops' }];
const REASONS: OverrideReason[] = [
  { id: '2', code: 'LATE', name: 'Late order', active: true, sortOrder: 2 },
  { id: '1', code: 'PROMO', name: 'Promotion', active: true, sortOrder: 1 },
  { id: '3', code: 'OLD', name: 'Retired', active: false, sortOrder: 3 },
];

const applied = (index = 0, leafCount = 1, heldCount = 0) => ({
  index,
  method: 'set' as const,
  leafCount,
  heldCount,
  resultingValue: null,
});
const ok = (
  request: AttributeCellEditRequest,
  counts: { leafCount?: number; heldCount?: number } = {},
): CellEditResult => ({
  versions: { model: 4, scenario: 10 },
  applied: request.edits.map((_, index) => applied(index, counts.leafCount, counts.heldCount)),
  rejected: [],
});

interface SetupOptions {
  /** The `cellFlags` of a cell by `lastValue|period`; 0 when absent. */
  flags?: Record<string, number>;
  /** The measure's override settings; the units measure is not an override measure without it. */
  override?: { baselineMeasureId: string; reasonRequiredAbovePct?: number } | undefined;
  cellsEdit?: (request: AttributeCellEditRequest) => Promise<CellEditResult>;
  setHeld?: ((request: AttributeHoldRequest) => Promise<HoldResult>) | undefined;
  reasons?: (() => Promise<readonly OverrideReason[]>) | undefined;
}

async function setup(options: SetupOptions = {}) {
  const flags = options.flags ?? {};
  const cellsQuery = vi.fn((query: Parameters<typeof answerCells>[0]) => {
    const result = answerCells(query);
    return Promise.resolve({
      ...result,
      meta: result.meta.map((row) => row.map(() => ({ editable: true }))),
      cellFlags: query.rows.map((row) =>
        query.measureIds.map(() =>
          query.periodIds.map((period) => flags[`${lastValueOf(row.path)}|${period}`] ?? 0),
        ),
      ),
    });
  });
  const edit = vi.fn(options.cellsEdit ?? ((request) => Promise.resolve(ok(request))));
  const hold = vi.fn(
    options.setHeld ??
      ((request: AttributeHoldRequest) =>
        Promise.resolve({
          versions: { model: 4, scenario: 10 },
          results: request.cells.map((_, index) => ({ index, leafCount: 3 })),
        })),
  );
  const loadReasons = vi.fn(options.reasons ?? (() => Promise.resolve(REASONS)));
  const model = {
    ...MODEL,
    measures: MODEL.measures.map((measure) =>
      options.override === undefined ? measure : { ...measure, override: options.override },
    ),
  };
  const runtime = createWorksheetRuntime({
    worksheet: WORKSHEET_FIXTURE,
    model,
    members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
    time: TIME_MEMBERS,
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: { cellsQuery, versions: vi.fn() },
    storage: createMemoryStorage(),
    editApi: {
      cellsEdit: edit,
      ...(options.setHeld === undefined && 'setHeld' in options ? {} : { setHeld: hold }),
      overrideReasons: loadReasons,
    },
    locale: 'en-US',
  });
  runtime.controller.toggleRow(LAPTOPS);
  const view = runtime.controller.getViewModel();
  await runtime.cache.request({
    scenarioId: view.scenarioId,
    rows: view.rows,
    columns: view.columns,
  });
  const row = (valueId: string): MeasureRowOfPath =>
    view.rows.find(
      (candidate): candidate is MeasureRowOfPath =>
        candidate.kind === 'measure' && lastValueOf(candidate.path) === valueId,
    ) as MeasureRowOfPath;
  const address = (valueId: string, periodId: string) => ({
    rowKey: row(valueId).key,
    columnKey: view.columns.find((column) => column.periodId === periodId)?.key as string,
  });
  const editor = runtime.editor!;
  const type = (cell: ReturnType<typeof address>, text: string) => {
    expect(editor.begin(cell)).toBe(true);
    runtime.interaction.getState().updateDraft(text);
  };
  return { runtime, editor, edit, hold, loadReasons, cellsQuery, address, type, row };
}

const OVERRIDE = { baselineMeasureId: 'm-base', reasonRequiredAbovePct: 10 };

describe('reachesReasonThreshold', () => {
  it('needs a reason at or above the threshold, and when the cell had no value or 0', () => {
    expect(reachesReasonThreshold(100, 109, 10)).toBe(false);
    expect(reachesReasonThreshold(100, 110, 10)).toBe(true);
    expect(reachesReasonThreshold(100, 80, 10)).toBe(true);
    expect(reachesReasonThreshold(null, 5, 10)).toBe(true);
    expect(reachesReasonThreshold(0, 5, 10)).toBe(true);
  });

  it('needs none without a threshold, or for a value that is cleared', () => {
    expect(reachesReasonThreshold(100, 500, undefined)).toBe(false);
    expect(reachesReasonThreshold(100, null, 10)).toBe(false);
  });
});

describe('the reason popover', () => {
  it('opens instead of saving when the change reaches the threshold, and saves with the answer', async () => {
    const { editor, edit, address, type, loadReasons, runtime } = await setup({
      override: OVERRIDE,
    });
    const cell = address('p-a', 'q1');
    type(cell, '150');
    const committing = editor.commit();
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    expect(edit).not.toHaveBeenCalled();
    expect(editor.session.getState().reasonPrompt).toMatchObject({ cell, required: true });
    expect(editor.session.getState().pending[addressKey(cell)]).toEqual({ value: 150 });
    await vi.waitFor(() => expect(editor.session.getState().reasons).toBeDefined());
    // Only the active reasons, in their order.
    expect(editor.session.getState().reasons).toEqual([
      { code: 'PROMO', name: 'Promotion' },
      { code: 'LATE', name: 'Late order' },
    ]);
    expect(loadReasons).toHaveBeenCalledTimes(1);

    editor.answerReason({ reasonCode: 'PROMO', note: 'Spring sale' });
    await committing;
    expect(editor.session.getState().reasonPrompt).toBeUndefined();
    expect(editor.session.getState().lastReason).toEqual({
      reasonCode: 'PROMO',
      note: 'Spring sale',
    });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].edits[0]).toMatchObject({
      value: 150,
      reasonCode: 'PROMO',
      note: 'Spring sale',
    });
    runtime.dispose();
  });

  it('saves without asking when the change stays under the threshold', async () => {
    const { editor, edit, address, type, loadReasons, runtime } = await setup({
      override: OVERRIDE,
    });
    type(address('p-a', 'q1'), '105');
    await editor.commit();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].edits[0]?.reasonCode).toBeUndefined();
    expect(loadReasons).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('drops the edit, without a request, when the user cancels', async () => {
    const { editor, edit, address, type, runtime } = await setup({ override: OVERRIDE });
    const cell = address('p-a', 'q1');
    type(cell, '500');
    const committing = editor.commit();
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    editor.cancelReason();
    await committing;
    expect(edit).not.toHaveBeenCalled();
    expect(editor.session.getState().reasonPrompt).toBeUndefined();
    expect(editor.session.getState().pending).toEqual({});
    expect(editor.session.getState().lastReason).toBeUndefined();
    runtime.dispose();
  });

  it('asks when the server says a reason is required and sends the edit again with it', async () => {
    const { editor, edit, address, type, runtime } = await setup({
      // No threshold on the client: only the server knows.
      cellsEdit: (request) =>
        Promise.resolve(
          request.edits[0]?.reasonCode === undefined
            ? {
                versions: { model: 4, scenario: 9 },
                applied: [],
                rejected: [
                  {
                    index: 0,
                    reason: 'reason_required' as const,
                    message: 'a reason is required for changes of 5% or more',
                  },
                ],
              }
            : ok(request),
        ),
    });
    type(address('p-a', 'q1'), '300');
    const committing = editor.commit();
    await vi.waitFor(() =>
      expect(editor.session.getState().reasonPrompt?.message).toBe(
        'a reason is required for changes of 5% or more',
      ),
    );
    editor.answerReason({ reasonCode: 'LATE' });
    await committing;
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit.mock.calls[1]?.[0].edits[0]?.reasonCode).toBe('LATE');
    expect(editor.session.getState().rejections).toEqual({});
    runtime.dispose();
  });

  it('carries the reason through the spread confirmation of an aggregate edit', async () => {
    const { editor, edit, address, type, runtime } = await setup({
      override: OVERRIDE,
      cellsEdit: (request) => Promise.resolve(ok(request, { leafCount: 26, heldCount: 4 })),
    });
    type(address('c-desktops', 'q1'), '900');
    const committing = editor.commit();
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    editor.answerReason({ reasonCode: 'PROMO' });
    await committing;
    expect(edit.mock.calls[0]?.[0]).toMatchObject({ dryRun: true });
    expect(edit.mock.calls[0]?.[0].edits[0]?.reasonCode).toBe('PROMO');
    expect(editor.session.getState().confirmation).toMatchObject({
      leafCount: 26,
      heldCount: 4,
      reason: { reasonCode: 'PROMO' },
    });
    await editor.confirm();
    expect(edit.mock.calls[1]?.[0].edits[0]?.reasonCode).toBe('PROMO');
    runtime.dispose();
  });

  it('offers an optional reason from the menu and saves without one when none is chosen', async () => {
    const { editor, edit, address, runtime } = await setup();
    const cell = address('p-a', 'q1');
    expect(editor.beginWithReason(cell)).toBe(true);
    runtime.interaction.getState().updateDraft('101');
    const committing = editor.commit();
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    expect(editor.session.getState().reasonPrompt?.required).toBe(false);
    editor.answerReason({});
    await committing;
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].edits[0]?.reasonCode).toBeUndefined();
    expect(editor.session.getState().lastReason).toBeUndefined();
    runtime.dispose();
  });

  it('asks the next commit again only for the cell it was offered for', async () => {
    const { editor, edit, address, type, runtime } = await setup();
    editor.beginWithReason(address('p-a', 'q1'));
    editor.cancel();
    type(address('p-a', 'q1'), '101');
    await editor.commit();
    expect(editor.session.getState().reasonPrompt).toBeUndefined();
    expect(edit).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('does not offer a reason for a cell that is not on the grid', async () => {
    const { editor, runtime } = await setup();
    expect(editor.beginWithReason({ rowKey: 'missing', columnKey: 'none' })).toBe(false);
    expect(editor.session.getState().reasonPrompt).toBeUndefined();
    runtime.dispose();
  });
});

describe('paste with a reason', () => {
  it('asks once for the whole paste and applies the answer to every edit that needs it', async () => {
    const { editor, edit, address, runtime } = await setup({ override: OVERRIDE });
    const pasting = editor.paste(address('p-a', 'q1'), '500\n900');
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    expect(editor.session.getState().reasonPrompt?.paste).toEqual({ count: 2 });
    editor.answerReason({ reasonCode: 'PROMO' });
    const summary = await pasting;
    expect(summary).toMatchObject({ applied: 2, rejected: 0 });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].edits.map((item) => item.reasonCode)).toEqual([
      'PROMO',
      'PROMO',
    ]);
    runtime.dispose();
  });

  it('applies the last reason of the session without asking again', async () => {
    const { editor, edit, address, type, runtime } = await setup({ override: OVERRIDE });
    type(address('p-a', 'q1'), '500');
    const first = editor.commit();
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    editor.answerReason({ reasonCode: 'LATE' });
    await first;

    const summary = await editor.paste(address('p-a', 'q1'), '700\n');
    expect(editor.session.getState().reasonPrompt).toBeUndefined();
    expect(summary.applied).toBe(1);
    expect(edit.mock.calls[1]?.[0].edits[0]?.reasonCode).toBe('LATE');
    runtime.dispose();
  });

  it('leaves the edits a reason is not needed for without one', async () => {
    const { editor, edit, address, type, runtime } = await setup({ override: OVERRIDE });
    type(address('p-a', 'q1'), '500');
    const first = editor.commit();
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    editor.answerReason({ reasonCode: 'LATE' });
    await first;
    // The fake server keeps 100 in the cell: 105 is under 10%, so no reason travels with it.
    await editor.paste(address('p-a', 'q1'), '105');
    expect(edit.mock.calls[1]?.[0].edits[0]?.reasonCode).toBeUndefined();
    runtime.dispose();
  });

  it('sends nothing when the user cancels the question', async () => {
    const { editor, edit, address, runtime } = await setup({ override: OVERRIDE });
    const pasting = editor.paste(address('p-a', 'q1'), '500\n900');
    await vi.waitFor(() => expect(editor.session.getState().reasonPrompt).toBeDefined());
    editor.cancelReason();
    expect(await pasting).toEqual({ applied: 0, skipped: 2, closed: 0, rejected: 0 });
    expect(edit).not.toHaveBeenCalled();
    expect(editor.session.getState().pending).toEqual({});
    runtime.dispose();
  });
});

describe('the cell menu state', () => {
  it('offers Clear override only on an override measure, enabled when something is overridden', async () => {
    const plain = await setup({ flags: { 'p-a|q1': FLAG_SOME_OVERRIDDEN } });
    expect(plain.editor.menuState(plain.address('p-a', 'q1')).clearOverride).toBe('hidden');
    plain.runtime.dispose();

    const { editor, address, runtime } = await setup({
      override: OVERRIDE,
      flags: { 'p-a|q1': FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN },
    });
    expect(editor.menuState(address('p-a', 'q1')).clearOverride).toBe('enabled');
    expect(editor.menuState(address('p-b', 'q1')).clearOverride).toBe('disabled');
    runtime.dispose();
  });

  it('offers Hold for cells that are not all held and Release hold for cells that are partly held', async () => {
    const { editor, address, runtime } = await setup({
      flags: {
        'p-a|q1': FLAG_SOME_HELD | FLAG_ALL_HELD,
        'p-b|q1': FLAG_SOME_HELD,
      },
    });
    expect(editor.menuState(address('p-a', 'q1'))).toMatchObject({
      canHold: false,
      canRelease: true,
    });
    expect(editor.menuState(address('p-b', 'q1'))).toMatchObject({
      canHold: true,
      canRelease: true,
    });
    expect(editor.menuState(address('c-desktops', 'q1'))).toMatchObject({
      canHold: true,
      canRelease: false,
    });
    runtime.dispose();
  });

  it('offers neither without a holds API', async () => {
    const { editor, address, runtime } = await setup({ setHeld: undefined });
    expect(editor.menuState(address('p-a', 'q1'))).toMatchObject({
      canHold: false,
      canRelease: false,
      editable: true,
    });
    runtime.dispose();
  });

  it('reaches the whole selected range when the cell is in it', async () => {
    const { editor, address, runtime, hold } = await setup();
    runtime.interaction.getState().selectCell(address('p-a', 'q1'));
    runtime.interaction.getState().extendSelection(address('p-b', 'q1'));
    const outcome = await editor.setHeld(address('p-b', 'q1'), true);
    expect(outcome).toEqual({ ok: true, leafCount: 6 });
    expect(hold.mock.calls[0]?.[0].cells).toHaveLength(2);
    runtime.dispose();
  });
});

describe('clear override', () => {
  const overridden = {
    'c-desktops|q1': FLAG_SOME_OVERRIDDEN,
    'p-a|q1': FLAG_ALL_OVERRIDDEN | FLAG_SOME_OVERRIDDEN,
  };

  it('asks how many leaves an aggregate clear reaches and clears after confirmation', async () => {
    const { editor, edit, address, runtime, cellsQuery } = await setup({
      override: OVERRIDE,
      flags: overridden,
      cellsEdit: (request) => Promise.resolve(ok(request, { leafCount: 26, heldCount: 2 })),
    });
    const cell = address('c-desktops', 'q1');
    expect(await editor.beginClear(cell)).toBe(true);
    expect(edit.mock.calls[0]?.[0]).toMatchObject({
      dryRun: true,
      edits: [{ clear: true, value: null, measureId: 'm-units', periodId: 'q1' }],
    });
    expect(editor.session.getState().clearConfirmation).toEqual({
      cells: [cell],
      leafCount: 26,
      heldCount: 2,
      aggregate: true,
      pending: false,
    });
    const queries = cellsQuery.mock.calls.length;
    const summary = await editor.confirmClear();
    expect(summary).toEqual({ cleared: 1, rejected: 0 });
    expect(edit.mock.calls[1]?.[0].dryRun).toBeUndefined();
    expect(edit.mock.calls[1]?.[0].edits[0]?.clear).toBe(true);
    expect(editor.session.getState().clearConfirmation).toBeUndefined();
    // The cells it can have changed were fetched again.
    expect(cellsQuery.mock.calls.length).toBeGreaterThan(queries);
    runtime.dispose();
  });

  it('confirms a leaf clear too, with a count of one', async () => {
    const { editor, address, runtime } = await setup({ override: OVERRIDE, flags: overridden });
    expect(await editor.beginClear(address('p-a', 'q1'))).toBe(true);
    expect(editor.session.getState().clearConfirmation).toMatchObject({
      leafCount: 1,
      aggregate: false,
    });
    runtime.dispose();
  });

  it('sends nothing when the user declines', async () => {
    const { editor, edit, address, runtime } = await setup({
      override: OVERRIDE,
      flags: overridden,
    });
    await editor.beginClear(address('p-a', 'q1'));
    editor.declineClear();
    expect(editor.session.getState().clearConfirmation).toBeUndefined();
    expect(edit).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('does nothing for a cell without an override', async () => {
    const { editor, edit, address, runtime } = await setup({ override: OVERRIDE });
    expect(await editor.beginClear(address('p-b', 'q1'))).toBe(false);
    expect(edit).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('shows the server refusal on the cell instead of a confirmation', async () => {
    const { editor, address, runtime } = await setup({
      override: OVERRIDE,
      flags: overridden,
      cellsEdit: () =>
        Promise.resolve({
          versions: { model: 4, scenario: 9 },
          applied: [],
          rejected: [{ index: 0, reason: 'not_editable' as const, message: 'read-only' }],
        }),
    });
    const cell = address('p-a', 'q1');
    expect(await editor.beginClear(cell)).toBe(false);
    const refusal = editor.session.getState().rejections[addressKey(cell)];
    expect(refusal).toMatchObject({ reason: 'action_failed', message: 'read-only' });
    runtime.dispose();
  });

  it('says so when the request fails, and offers no retry that would save a value', async () => {
    const { editor, address, runtime } = await setup({
      override: OVERRIDE,
      flags: overridden,
      cellsEdit: () => Promise.reject(new Error('offline')),
    });
    const cell = address('p-a', 'q1');
    expect(await editor.beginClear(cell)).toBe(false);
    expect(editor.session.getState().rejections[addressKey(cell)]?.reason).toBe('action_failed');
    runtime.dispose();
  });
});

describe('hold and release', () => {
  it('sends the cell to /holds, then fetches the changed cells again', async () => {
    const { editor, hold, address, runtime, cellsQuery } = await setup();
    const queries = cellsQuery.mock.calls.length;
    const outcome = await editor.setHeld(address('c-desktops', 'q1'), true);
    expect(outcome).toEqual({ ok: true, leafCount: 3 });
    expect(hold.mock.calls[0]?.[0]).toEqual({
      scenarioId: 's-plan',
      worksheetId: '21',
      cells: [
        {
          path: [{ attributeId: 'a-category', valueId: 'c-desktops' }],
          measureId: 'm-units',
          periodId: 'q1',
        },
      ],
      held: true,
    });
    expect(cellsQuery.mock.calls.length).toBeGreaterThan(queries);
    await editor.setHeld(address('c-desktops', 'q1'), false);
    expect(hold.mock.calls[1]?.[0].held).toBe(false);
    runtime.dispose();
  });

  it('reports a failed request without changing anything', async () => {
    const { editor, address, runtime } = await setup({
      setHeld: () => Promise.reject(new Error('offline')),
    });
    const outcome = await editor.setHeld(address('p-a', 'q1'), true);
    expect(outcome.ok).toBe(false);
    runtime.dispose();
  });
});
