import type {
  AttributeCellDetail,
  AttributeCellEditRequest,
  AttributeHoldRequest,
  AttributeHistoryResult,
  CellEditResult,
} from '@demandpro/domain';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  CATEGORY_ID,
  INTERSECTIONS,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  answerCells,
  lastValueOf,
} from '../api_fixtures';
import {
  FLAG_ALL_HELD,
  FLAG_ALL_OVERRIDDEN,
  FLAG_SOME_HELD,
  FLAG_SOME_OVERRIDDEN,
} from '../cell_flags';
import { createWorksheetRuntime } from '../runtime';
import { createMemoryStorage } from '../storage';
import { WorksheetGridView } from './worksheet_grid_view';

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  });
});

/** Desktops expanded: Desktop D is a leaf, Laptops stays collapsed (an aggregate). */
const DESKTOPS = [{ attributeId: CATEGORY_ID, valueId: 'c-desktops' }];
const REASONS = [
  { id: '1', code: 'PROMO', name: 'Promotion', active: true, sortOrder: 1 },
  { id: '2', code: 'LATE', name: 'Late order', active: true, sortOrder: 2 },
];

const ok = (leafCount = 1, heldCount = 0): CellEditResult => ({
  versions: { model: 4, scenario: 10 },
  applied: [{ index: 0, method: 'set', leafCount, heldCount, resultingValue: null }],
  rejected: [],
});

interface MountOptions {
  flags?: Record<string, number>;
  edit?: (request: AttributeCellEditRequest) => CellEditResult;
  history?: (cursor: string | undefined) => AttributeHistoryResult;
  detail?: (request: { measureId: string; periodId: string }) => AttributeCellDetail;
}

/** The fixture with an override measure (10% threshold) whose flags the test controls. */
function mount(options: MountOptions = {}) {
  const flags = { ...options.flags };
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
  const cellsEdit = vi.fn((request: AttributeCellEditRequest) =>
    Promise.resolve((options.edit ?? (() => ok()))(request)),
  );
  const setHeld = vi.fn((request: AttributeHoldRequest) => {
    for (const cell of request.cells) {
      const key = `${lastValueOf(cell.path)}|${cell.periodId}`;
      flags[key] = request.held ? FLAG_SOME_HELD | FLAG_ALL_HELD : 0;
    }
    return Promise.resolve({
      versions: { model: 4, scenario: 11 },
      results: request.cells.map((_, index) => ({ index, leafCount: 3 })),
    });
  });
  const loadHistory = vi.fn(() => Promise.resolve(options.history?.(undefined) ?? { entries: [] }));
  const loadCellDetail = vi.fn((request: { measureId: string; periodId: string }) =>
    options.detail === undefined
      ? Promise.reject(new Error('no detail'))
      : Promise.resolve(options.detail(request)),
  );
  const runtime = createWorksheetRuntime({
    worksheet: WORKSHEET_FIXTURE,
    model: {
      ...MODEL,
      measures: MODEL.measures.map((measure) => ({
        ...measure,
        override: { baselineMeasureId: 'm-base', reasonRequiredAbovePct: 10 },
      })),
    },
    members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
    time: TIME_MEMBERS,
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: { cellsQuery, versions: vi.fn() },
    storage: createMemoryStorage(),
    editApi: {
      cellsEdit,
      setHeld,
      overrideReasons: () => Promise.resolve(REASONS),
    },
    locale: 'en-US',
  });
  runtime.controller.toggleRow(DESKTOPS);
  render(
    <TooltipProvider>
      <WorksheetGridView
        controller={runtime.controller}
        cache={runtime.cache}
        interaction={runtime.interaction}
        editor={runtime.editor}
        dimensions={runtime.dimensions}
        dimensionNames={runtime.dimensionNames}
        timeIndex={runtime.timeIndex}
        measures={runtime.measures}
        locale="en-US"
        loadHistory={loadHistory}
        loadCellDetail={loadCellDetail}
      />
      <Toaster />
    </TooltipProvider>,
  );
  return { runtime, cellsEdit, cellsQuery, setHeld, loadHistory, loadCellDetail, flags };
}

const cell = (name: RegExp) => screen.findByRole('gridcell', { name });
const LEAF = /Units for Desktops, Desktop D, Q1 2026: 400/;
const AGGREGATE = /Units for Laptops, Q1 2026: 300/;

async function openMenu(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  await user.pointer({ keys: '[MouseRight]', target });
  return screen.findByRole('menu', { name: 'Cell actions' });
}

describe('the reason popover in the grid', () => {
  it('cannot be saved without a reason, then saves with the reason and note', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount();
    await user.click(await cell(LEAF));
    await user.keyboard('{Enter}');
    await user.keyboard('999{Enter}');
    const popover = await screen.findByText('Reason for this change');
    expect(cellsEdit).not.toHaveBeenCalled();
    // The value shows while the popover is open.
    const form = popover.closest('[data-slot="popover-content"]') as HTMLElement;

    await user.click(within(form).getByRole('button', { name: 'Save edit' }));
    expect(within(form).getByText('Choose a reason to save this edit.')).toBeInTheDocument();
    expect(cellsEdit).not.toHaveBeenCalled();

    await user.click(within(form).getByRole('combobox', { name: /Reason/ }));
    await user.click(await screen.findByRole('option', { name: 'Late order' }));
    // Picking a reason moves on to the note, where Enter confirms.
    await waitFor(() => expect(within(form).getByRole('textbox', { name: /Note/ })).toHaveFocus());
    await user.keyboard('Customer pull-in{Enter}');
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(1));
    expect(cellsEdit.mock.calls[0]?.[0].edits[0]).toMatchObject({
      value: 999,
      reasonCode: 'LATE',
      note: 'Customer pull-in',
    });
    await waitFor(() => expect(screen.queryByText('Reason for this change')).toBeNull());
    await waitFor(() => expect(screen.getByRole('gridcell', { selected: true })).toHaveFocus());
  });

  it('cancels the edit with Escape: nothing is sent and the old value shows', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount();
    await user.click(await cell(LEAF));
    await user.keyboard('{Enter}999{Enter}');
    await screen.findByText('Reason for this change');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('Reason for this change')).toBeNull());
    expect(cellsEdit).not.toHaveBeenCalled();
    expect(await cell(LEAF)).toHaveTextContent('400');
    await waitFor(() => expect(screen.getByRole('gridcell', { selected: true })).toHaveFocus());
  });

  it('is not asked for a change under the threshold', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount();
    await user.click(await cell(LEAF));
    await user.keyboard('{Enter}410{Enter}');
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Reason for this change')).toBeNull();
  });

  it('offers an optional reason from the menu, and saves without one', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount();
    const menu = await openMenu(user, await cell(LEAF));
    await user.click(within(menu).getByRole('menuitem', { name: 'Edit with reason…' }));
    const input = await screen.findByRole('textbox', {
      name: /^Edit Units for Desktops, Desktop D/,
    });
    await user.clear(input);
    await user.type(input, '405{Enter}');
    const title = await screen.findByText('Reason for this change');
    const form = title.closest('[data-slot="popover-content"]') as HTMLElement;
    expect(within(form).getByText('Reason (optional)')).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Save edit' }));
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(1));
    expect(cellsEdit.mock.calls[0]?.[0].edits[0]?.reasonCode).toBeUndefined();
  });

  it('asks once for a paste through the menu, naming how many edits need the reason', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: vi.fn(() => Promise.resolve('900')), writeText: vi.fn() },
    });
    const menu = await openMenu(user, await cell(LEAF));
    await user.click(within(menu).getByRole('menuitem', { name: /^Paste/ }));
    const title = await screen.findByText('Reason for 1 pasted edit');
    const form = title.closest('[data-slot="popover-content"]') as HTMLElement;
    await user.click(within(form).getByRole('combobox', { name: /Reason/ }));
    await user.click(await screen.findByRole('option', { name: 'Promotion' }));
    await user.click(within(form).getByRole('button', { name: 'Paste with reason' }));
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(1));
    expect(cellsEdit.mock.calls[0]?.[0].edits[0]).toMatchObject({
      value: 900,
      reasonCode: 'PROMO',
    });
  });
});

describe('spread confirmation', () => {
  it('states how many held leaves keep their values', async () => {
    const user = userEvent.setup();
    mount({ edit: () => ok(26, 4) });
    await user.click(await cell(AGGREGATE));
    // 330 is under 10% away from 300, so no reason comes first.
    await user.keyboard('{Enter}310{Enter}');
    expect(await screen.findByText(/Spread 310 across 26 leaf cells/)).toBeInTheDocument();
    expect(screen.getByText('4 held leaf cells keep their values.')).toBeInTheDocument();
  });
});

describe('clear override', () => {
  const OVERRIDDEN = {
    'c-laptops|q1': FLAG_SOME_OVERRIDDEN,
    'p-d|q1': FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN,
  };

  it('confirms an aggregate clear with the leaf count, then clears', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount({ flags: OVERRIDDEN, edit: () => ok(26, 2) });
    const menu = await openMenu(user, await cell(AGGREGATE));
    await user.click(within(menu).getByRole('menuitem', { name: 'Clear override' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Clear overrides on 26 leaf cells?',
    });
    expect(within(dialog).getByText(/2 held cells keep their override/)).toBeInTheDocument();
    expect(cellsEdit.mock.calls[0]?.[0].dryRun).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: 'Clear overrides' }));
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(2));
    expect(cellsEdit.mock.calls[1]?.[0]).toMatchObject({ edits: [{ clear: true, value: null }] });
    expect(cellsEdit.mock.calls[1]?.[0].dryRun).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('confirms a leaf clear too, and Cancel sends nothing', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount({ flags: OVERRIDDEN });
    const menu = await openMenu(user, await cell(LEAF));
    await user.click(within(menu).getByRole('menuitem', { name: 'Clear override' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Clear override on this cell?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(cellsEdit).toHaveBeenCalledTimes(1);
  });

  it('disables Clear override on a cell with nothing overridden', async () => {
    const user = userEvent.setup();
    mount({ flags: { 'c-laptops|q1': FLAG_SOME_OVERRIDDEN } });
    const menu = await openMenu(user, await cell(LEAF));
    expect(within(menu).getByRole('menuitem', { name: 'Clear override' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

describe('hold and release', () => {
  it('shows the pin at once after Hold and removes it after Release hold, without a reload', async () => {
    const user = userEvent.setup();
    const { setHeld } = mount();
    let menu = await openMenu(user, await cell(LEAF));
    expect(within(menu).queryByRole('menuitem', { name: 'Release hold' })).toBeNull();
    await user.click(within(menu).getByRole('menuitem', { name: 'Hold' }));
    await waitFor(() => expect(setHeld).toHaveBeenCalledTimes(1));
    expect(setHeld.mock.calls[0]?.[0]).toMatchObject({ held: true });
    const held = await cell(/Units for Desktops, Desktop D, Q1 2026: 400, held, editable$/);
    expect(held.querySelector('[data-glyph="hold"]')?.getAttribute('data-coverage')).toBe('all');
    expect(await screen.findByText(/Held 3 cells/)).toBeInTheDocument();

    menu = await openMenu(user, held);
    expect(within(menu).queryByRole('menuitem', { name: 'Hold' })).toBeNull();
    await user.click(within(menu).getByRole('menuitem', { name: 'Release hold' }));
    await waitFor(() => expect(setHeld).toHaveBeenCalledTimes(2));
    expect(setHeld.mock.calls[1]?.[0]).toMatchObject({ held: false });
    const released = await cell(/Units for Desktops, Desktop D, Q1 2026: 400, editable$/);
    expect(released.querySelector('[data-glyph="hold"]')).toBeNull();
  });

  it('offers both on a partly held aggregate', async () => {
    const user = userEvent.setup();
    mount({ flags: { 'c-laptops|q1': FLAG_SOME_HELD } });
    const menu = await openMenu(user, await cell(/Q1 2026: 300, partly held, editable$/));
    expect(within(menu).getByRole('menuitem', { name: 'Hold' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Release hold' })).toBeInTheDocument();
  });
});

describe('history sheet', () => {
  it('opens from the menu with the cell in its title and loads the history again on every open', async () => {
    const user = userEvent.setup();
    const { loadHistory } = mount({
      history: () => ({
        entries: [
          {
            at: '2026-12-12T10:00:00Z',
            user: 'Rakesh',
            method: 'set',
            oldAggregate: 400,
            newAggregate: 999,
            leafCount: 1,
            reasonCode: 'PROMO',
            reasonName: 'Promotion',
            note: 'Spring sale',
            scope: { path: [], periodId: 'q1', periodName: 'Q1 2026' },
            sameCell: true,
          },
        ],
      }),
    });
    let menu = await openMenu(user, await cell(LEAF));
    await user.click(within(menu).getByRole('menuitem', { name: 'Show history…' }));
    const sheet = await screen.findByRole('dialog', { name: 'History' });
    expect(within(sheet).getByText(/Units/)).toBeInTheDocument();
    expect(await within(sheet).findByText('Spring sale')).toBeInTheDocument();
    expect(within(sheet).getByText(/Promotion/)).toBeInTheDocument();
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(loadHistory.mock.calls[0]).toEqual([
      expect.objectContaining({
        scenarioId: 's-plan',
        measureId: 'm-units',
        periodId: 'q1',
        path: [...DESKTOPS, { attributeId: 'a-item', valueId: 'p-d' }],
        cursor: undefined,
      }),
    ]);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'History' })).toBeNull());
    // The cell has the keyboard back.
    await waitFor(() => expect(screen.getByRole('gridcell', { name: LEAF })).toHaveFocus());
    menu = await openMenu(user, await cell(LEAF));
    await user.click(within(menu).getByRole('menuitem', { name: 'Show history…' }));
    await screen.findByRole('dialog', { name: 'History' });
    await waitFor(() => expect(loadHistory).toHaveBeenCalledTimes(2));
  });

  it('shows the empty state when nothing changed the cell', async () => {
    const user = userEvent.setup();
    mount();
    const menu = await openMenu(user, await cell(LEAF));
    await user.click(within(menu).getByRole('menuitem', { name: 'Show history…' }));
    expect(await screen.findByText('No edits changed this cell yet')).toBeInTheDocument();
  });
});

describe('override and hold tooltips with detail (#278)', () => {
  const STAMP = { user: 'rakesh', at: '2026-12-12T12:00:00Z' };

  it('asks for no detail while the grid renders, scrolls and is not hovered', async () => {
    const { loadCellDetail } = mount({
      flags: { 'p-d|q1': FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN },
    });
    await cell(LEAF);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(loadCellDetail).not.toHaveBeenCalled();
  });

  it('shows baseline, change, user, date and reason on a hovered overridden leaf', async () => {
    const { loadCellDetail } = mount({
      flags: { 'p-d|q1': FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN },
      detail: () => ({
        leafCount: 1,
        overriddenCount: 1,
        heldCount: 0,
        value: 400,
        baseline: 350,
        override: { ...STAMP, reasonName: 'Promotion' },
      }),
    });
    const target = await cell(LEAF);
    expect(target).toHaveAttribute('title', 'Override: 400');
    await userEvent.setup().hover(target);
    await waitFor(() =>
      expect(target).toHaveAttribute(
        'title',
        'Override: 400 (baseline 350, +14.3%) · rakesh · Dec 12 · Promotion',
      ),
    );
    expect(loadCellDetail).toHaveBeenCalledTimes(1);
  });

  it('says how many of how many cells a partly overridden and partly held aggregate has', async () => {
    mount({
      flags: { 'c-laptops|q1': FLAG_SOME_OVERRIDDEN | FLAG_SOME_HELD },
      detail: () => ({
        leafCount: 26,
        overriddenCount: 4,
        heldCount: 3,
        value: 300,
        baseline: 280,
        override: STAMP,
        hold: STAMP,
      }),
    });
    const target = await cell(AGGREGATE);
    await userEvent.setup().hover(target);
    await waitFor(() =>
      expect(target).toHaveAttribute(
        'title',
        'Overrides on 4 of 26 cells · rakesh · Dec 12 · 3 of 26 cells held · rakesh · Dec 12',
      ),
    );
  });

  it('shows who held a fully held cell and when, on keyboard focus too', async () => {
    mount({
      flags: { 'p-d|q1': FLAG_SOME_HELD | FLAG_ALL_HELD },
      detail: () => ({
        leafCount: 1,
        overriddenCount: 0,
        heldCount: 1,
        value: 400,
        hold: STAMP,
      }),
    });
    const target = await cell(LEAF);
    target.focus();
    await waitFor(() =>
      expect(target).toHaveAttribute('title', 'Held: excluded from spreads · rakesh · Dec 12'),
    );
  });

  it('keeps the flag wording when the detail cannot be loaded', async () => {
    const { loadCellDetail } = mount({
      flags: { 'p-d|q1': FLAG_SOME_HELD | FLAG_ALL_HELD },
    });
    const target = await cell(LEAF);
    await userEvent.setup().hover(target);
    await waitFor(() => expect(loadCellDetail).toHaveBeenCalled());
    expect(target).toHaveAttribute('title', 'Held: excluded from spreads');
  });
});
