import type { AttributeCellEditRequest, CellEditResult } from '@demandpro/domain';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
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

const applied = (leafCount = 1, heldCount = 0) => ({
  index: 0,
  method: 'set' as const,
  leafCount,
  heldCount,
  resultingValue: null,
});
const ok = (leafCount = 1, heldCount = 0): CellEditResult => ({
  versions: { model: 4, scenario: 10 },
  applied: [applied(leafCount, heldCount)],
  rejected: [],
});

/** Desktops expanded: Desktop D is an item row (a leaf), Laptops stays collapsed (an aggregate). */
const DESKTOPS = [{ attributeId: CATEGORY_ID, valueId: 'c-desktops' }];

/** The fixture's cells, every one editable, with values the test can change. */
function mount(
  answer: (request: AttributeCellEditRequest) => CellEditResult,
  readOnlyDesktop = false,
) {
  const values = new Map<string, number | null>();
  const cellsQuery = vi.fn((query: Parameters<typeof answerCells>[0]) => {
    const result = answerCells(query);
    return Promise.resolve({
      ...result,
      values: result.values.map((row, r) =>
        row.map((measure) =>
          measure.map((value, p) => {
            const key = `${lastValueOf(query.rows[r]?.path ?? [])}|${query.periodIds[p]}`;
            return values.has(key) ? (values.get(key) ?? null) : value;
          }),
        ),
      ),
      meta: result.meta.map((row, r) =>
        row.map(() =>
          readOnlyDesktop && lastValueOf(query.rows[r]?.path ?? []) === 'p-d'
            ? { editable: false, reason: 'read_only_measure' as const }
            : { editable: true },
        ),
      ),
    });
  });
  const cellsEdit = vi.fn((request: AttributeCellEditRequest) => {
    const result = answer(request);
    const edit = request.edits[0];
    if (request.dryRun !== true && result.rejected.length === 0 && edit !== undefined) {
      values.set(`${lastValueOf(edit.path)}|${edit.periodId}`, edit.value);
    }
    return Promise.resolve(result);
  });
  const runtime = createWorksheetRuntime({
    worksheet: WORKSHEET_FIXTURE,
    model: MODEL,
    members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
    time: TIME_MEMBERS,
    intersections: new Map([['cube-demand', INTERSECTIONS]]),
    fetcher: { cellsQuery, versions: vi.fn() },
    storage: createMemoryStorage(),
    editApi: { cellsEdit },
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
      />
    </TooltipProvider>,
  );
  return { runtime, cellsQuery, cellsEdit, values };
}

const cellNamed = (name: RegExp | string) => screen.findByRole('gridcell', { name });

/** Selects a cell with a click and returns it. */
async function select(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  const cell = await cellNamed(name);
  await user.click(cell);
  await waitFor(() => expect(screen.getByRole('gridcell', { selected: true })).toHaveFocus());
  return cell;
}

describe('editing cells in the grid', () => {
  it('opens the editor on Enter with the value selected, and saves a leaf edit at once', async () => {
    const { cellsEdit } = mount(() => ok());
    const user = userEvent.setup();
    await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('{Enter}');
    const input = await screen.findByRole('textbox', {
      name: /^Edit Units for Desktops, Desktop D/,
    });
    expect(input).toHaveValue('400');
    expect(input).toHaveFocus();
    await user.keyboard('450{Enter}');
    expect(cellsEdit).toHaveBeenCalledTimes(1);
    expect(cellsEdit.mock.calls[0]?.[0].edits[0]).toMatchObject({ value: 450, expectedValue: 400 });
    // The new value is on screen, from the refetch, and the editor is gone.
    expect(
      await cellNamed(/^Units for Desktops, Desktop D, Q1 2026: 450, editable$/),
    ).toHaveFocus();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('starts the text with a typed digit, and cancels with Escape', async () => {
    const { cellsEdit } = mount(() => ok());
    const user = userEvent.setup();
    await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('7');
    const input = await screen.findByRole('textbox');
    expect(input).toHaveValue('7');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(cellsEdit).not.toHaveBeenCalled();
    expect(
      await cellNamed(/^Units for Desktops, Desktop D, Q1 2026: 400, editable$/),
    ).toHaveFocus();
  });

  it('opens on F2 and on a double click', async () => {
    mount(() => ok());
    const user = userEvent.setup();
    const cell = await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('{F2}');
    expect(await screen.findByRole('textbox')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.dblClick(cell);
    expect(await screen.findByRole('textbox')).toHaveValue('400');
  });

  it('commits with Tab', async () => {
    const { cellsEdit } = mount(() => ok());
    const user = userEvent.setup();
    await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('{Enter}');
    await user.keyboard('{Control>}a{/Control}500{Tab}');
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(1));
    expect(cellsEdit.mock.calls[0]?.[0].edits[0]?.value).toBe(500);
  });

  it('shows a message and keeps the editor open for text that is not a number', async () => {
    const { cellsEdit } = mount(() => ok());
    const user = userEvent.setup();
    await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('{Enter}abc{Enter}');
    const input = await screen.findByRole('textbox');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Enter a number/);
    expect(input).toHaveFocus();
    expect(cellsEdit).not.toHaveBeenCalled();
  });

  it('does not open an editor on a read-only cell, and marks it with a lock glyph and its reason', async () => {
    const { runtime, cellsEdit } = mount(() => ok(), true);
    const user = userEvent.setup();
    const cell = await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400, read-only$/);
    // The glyph is always there, so the state is never shown by colour alone.
    expect(cell.querySelector('.lucide-lock')).not.toBeNull();
    expect(cell).toHaveAttribute('title', 'This measure is calculated and cannot be edited');
    await user.keyboard('{Enter}');
    await user.keyboard('5');
    expect(runtime.interaction.getState().edit).toBeUndefined();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(cellsEdit).not.toHaveBeenCalled();
  });

  it('asks before spreading an aggregate edit, with the leaf count and the held leaves', async () => {
    const { cellsEdit } = mount((request) => (request.dryRun === true ? ok(26, 3) : ok(26, 3)));
    const user = userEvent.setup();
    await select(user, /^Units for Laptops, Q1 2026: 300/);
    await user.keyboard('{Enter}');
    await user.keyboard('150{Enter}');
    const popover = await screen.findByRole('dialog');
    expect(popover).toHaveTextContent(
      'Spread 150 across 26 leaf cells in proportion to current values',
    );
    expect(popover).toHaveTextContent('3 held leaf cells keep their values.');
    expect(cellsEdit).toHaveBeenCalledTimes(1);
    expect(cellsEdit.mock.calls[0]?.[0].dryRun).toBe(true);
    // The typed value is already on the cell, as the optimistic value.
    expect(
      screen.getByRole('gridcell', { name: /^Units for Laptops, Q1 2026: 150/ }),
    ).toBeVisible();

    await user.click(within(popover).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(2));
    expect(cellsEdit.mock.calls[1]?.[0].dryRun).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('puts the old value back when the user cancels the confirmation', async () => {
    const { cellsEdit } = mount(() => ok(4));
    const user = userEvent.setup();
    await select(user, /^Units for Laptops, Q1 2026: 300/);
    await user.keyboard('{Enter}150{Enter}');
    const popover = await screen.findByRole('dialog');
    expect(popover).toHaveTextContent('Spread 150 across 4 leaf cells');
    await user.click(within(popover).getByRole('button', { name: 'Cancel' }));
    expect(await cellNamed(/^Units for Laptops, Q1 2026: 300, editable$/)).toBeVisible();
    expect(cellsEdit).toHaveBeenCalledTimes(1);
  });

  it('says one leaf cell in the singular', async () => {
    mount(() => ok(1, 1));
    const user = userEvent.setup();
    await select(user, /^Units for Laptops, Q1 2026: 300/);
    await user.keyboard('{Enter}150{Enter}');
    const popover = await screen.findByRole('dialog');
    expect(popover).toHaveTextContent('across 1 leaf cell in');
    expect(popover).toHaveTextContent('1 held leaf cell keeps its value.');
  });

  it('stops asking for the rest of the session when the user opts out', async () => {
    const { cellsEdit } = mount(() => ok(4));
    const user = userEvent.setup();
    await select(user, /^Units for Laptops, Q1 2026: 300/);
    await user.keyboard('{Enter}150{Enter}');
    const popover = await screen.findByRole('dialog');
    await user.click(
      within(popover).getByRole('checkbox', { name: 'Do not ask again this session' }),
    );
    await user.click(within(popover).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const second = await select(user, /^Units for Laptops, Q2 2026: 600/);
    expect(second).toBeVisible();
    await user.keyboard('{Enter}250{Enter}');
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(3));
    expect(cellsEdit.mock.calls[2]?.[0].dryRun).toBeUndefined();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('rolls back a rejected edit and says why', async () => {
    mount(() => ({
      versions: { model: 4, scenario: 9 },
      applied: [],
      rejected: [{ index: 0, reason: 'locked_in_scope', message: 'closed' }],
    }));
    const user = userEvent.setup();
    await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('{Enter}450{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Some of the cells below are in a closed period');
    const cell = screen.getByRole('gridcell', {
      name: /^Units for Desktops, Desktop D, Q1 2026: 400, editable$/,
    });
    expect(cell.className).toContain('border-destructive');
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(cell.className).not.toContain('border-destructive');
  });

  it('shows the current value on a conflict and saves again on Retry', async () => {
    let attempt = 0;
    const { cellsEdit } = mount(() => {
      attempt += 1;
      return attempt === 1
        ? {
            versions: { model: 4, scenario: 9 },
            applied: [],
            rejected: [{ index: 0, reason: 'conflict', currentValue: 420, message: 'changed' }],
          }
        : ok();
    });
    const user = userEvent.setup();
    await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('{Enter}450{Enter}');
    const popover = await screen.findByRole('dialog');
    expect(popover).toHaveTextContent('Someone else changed this cell');
    expect(popover).toHaveTextContent('Current value: 420');
    await user.click(within(popover).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(2));
    expect(cellsEdit.mock.calls[1]?.[0].edits[0]).toMatchObject({ value: 450, expectedValue: 420 });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers a retry when the request itself fails', async () => {
    const { runtime } = mount(() => {
      throw new Error('offline');
    });
    const user = userEvent.setup();
    await select(user, /^Units for Desktops, Desktop D, Q1 2026: 400/);
    await user.keyboard('{Enter}450{Enter}');
    expect(await screen.findByRole('dialog')).toHaveTextContent('The edit could not be saved');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(Object.keys(runtime.editor!.session.getState().pending)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the grid read-only without an editor', async () => {
    const cellsQuery = vi.fn((query) => Promise.resolve(answerCells(query)));
    const runtime = createWorksheetRuntime({
      worksheet: WORKSHEET_FIXTURE,
      model: MODEL,
      members: new Map([[PRODUCT_ID, PRODUCT_MEMBERS]]),
      time: TIME_MEMBERS,
      intersections: new Map([['cube-demand', INTERSECTIONS]]),
      fetcher: { cellsQuery, versions: vi.fn() },
      storage: createMemoryStorage(),
    });
    render(
      <TooltipProvider>
        <WorksheetGridView
          controller={runtime.controller}
          cache={runtime.cache}
          interaction={runtime.interaction}
          dimensions={runtime.dimensions}
          dimensionNames={runtime.dimensionNames}
          timeIndex={runtime.timeIndex}
          measures={runtime.measures}
        />
      </TooltipProvider>,
    );
    const user = userEvent.setup();
    const cell = await cellNamed(/^Units for Laptops, Q1 2026/);
    await user.click(cell);
    cell.focus();
    await user.keyboard('{Enter}5');
    expect(screen.queryByRole('textbox')).toBeNull();
    await act(async () => undefined);
  });
});
