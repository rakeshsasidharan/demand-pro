import type { CellEditRequest, CellEditResult } from '@demandpro/domain';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  INTERSECTIONS,
  MODEL,
  PRODUCT_ID,
  PRODUCT_MEMBERS,
  TIME_ID,
  TIME_MEMBERS,
  WORKSHEET_FIXTURE,
  answerCells,
} from '../api_fixtures';
import { createWorksheetRuntime } from '../runtime';
import { createMemoryStorage } from '../storage';
import { WorksheetGridView } from './worksheet_grid_view';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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

/** The fixture's cells, every one editable, with values the test can change. */
function mount(answer: (request: CellEditRequest) => CellEditResult, readOnlyDesktops = false) {
  const values = new Map<string, number | null>();
  const cellsQuery = vi.fn((query: Parameters<typeof answerCells>[0]) => {
    const result = answerCells(query);
    return Promise.resolve({
      ...result,
      values: result.values.map((row, r) =>
        row.map((measure) =>
          measure.map((value, p) => {
            const key = `${query.rows[r]?.members[PRODUCT_ID]}|${query.periodIds[p]}`;
            return values.has(key) ? (values.get(key) ?? null) : value;
          }),
        ),
      ),
      meta: result.meta.map((row, r) =>
        row.map(() =>
          readOnlyDesktops && query.rows[r]?.members[PRODUCT_ID] === 'p-desktops'
            ? { editable: false, reason: 'level_not_editable' as const }
            : { editable: true },
        ),
      ),
    });
  });
  const cellsEdit = vi.fn((request: CellEditRequest) => {
    const result = answer(request);
    if (request.dryRun !== true) {
      for (const [index, edit] of request.edits.entries()) {
        if (!result.rejected.some((entry) => entry.index === index)) {
          values.set(`${edit.members[PRODUCT_ID]}|${edit.periodId}`, edit.value);
        }
      }
    }
    return Promise.resolve(result);
  });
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
    editApi: { cellsEdit },
    locale: 'en-US',
  });
  render(
    <TooltipProvider>
      <WorksheetGridView
        controller={runtime.controller}
        cache={runtime.cache}
        interaction={runtime.interaction}
        editor={runtime.editor}
        dimensions={runtime.dimensions}
        dimensionNames={runtime.dimensionNames}
        rowDimensionIds={WORKSHEET_FIXTURE.rowDimensionIds}
        timeIndex={runtime.timeIndex}
        measures={runtime.measures}
        locale="en-US"
      />
    </TooltipProvider>,
  );
  return { runtime, cellsQuery, cellsEdit, values };
}

const cellNamed = (name: RegExp | string) => screen.findByRole('gridcell', { name });

async function select(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  const cell = await cellNamed(name);
  await user.click(cell);
  await waitFor(() => expect(screen.getByRole('gridcell', { selected: true })).toHaveFocus());
  return cell;
}

const every = (count: number): CellEditResult => ({
  versions: { model: 4, scenario: 10 },
  applied: Array.from({ length: count }, (_, index) => ({
    index,
    method: 'set' as const,
    leafCount: 1,
    heldCount: 0,
    resultingValue: null,
  })),
  rejected: [],
});

describe('range selection, copy and paste', () => {
  it('extends the selection with Shift+arrows and Shift+click, and shows the sum and count', async () => {
    const user = userEvent.setup();
    const { runtime } = mount(() => every(1));
    await select(user, /^Units for Laptops, Q1 2026: 200/);
    await user.keyboard('{Shift>}{ArrowRight}{ArrowDown}{/Shift}');
    const selection = runtime.interaction.getState().selection;
    expect(selection?.anchor.columnKey).toBe('t:q1');
    expect(selection?.focus.columnKey).toBe('t:q2');
    const bar = await screen.findByTestId('worksheet-status-bar');
    await waitFor(() => expect(bar).toHaveTextContent('Σ 1,500'));
    expect(bar).toHaveTextContent('count 4');
    expect(screen.getAllByRole('gridcell', { selected: true })).toHaveLength(4);
    // A plain click starts again from one cell; Shift+click grows from it.
    await user.click(await cellNamed(/^Units for Desktops, Q1 2026: 400/));
    expect(bar).not.toHaveTextContent('Σ');
    await user.keyboard('{Shift>}');
    await user.click(await cellNamed(/^Units for Desktops, Q2 2026: 600/));
    await user.keyboard('{/Shift}');
    await waitFor(() => expect(bar).toHaveTextContent('Σ 1,000'));
  });

  it('copies the selected cells as tab-separated raw values', async () => {
    const user = userEvent.setup();
    mount(() => every(1));
    await select(user, /^Units for Laptops, Q1 2026: 200/);
    await user.keyboard('{Shift>}{ArrowRight}{ArrowDown}{/Shift}');
    const setData = vi.fn();
    const focused = document.activeElement as HTMLElement;
    fireEvent.copy(focused, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith('text/plain', '200\t300\n400\t600');
  });

  it('pastes at the focused cell as one ordered batch and reports the outcome', async () => {
    const user = userEvent.setup();
    const { cellsEdit } = mount(() => every(2), true);
    await select(user, /^Units for Laptops, Q1 2026: 200/);
    await user.paste('10\t20\n30\t40');
    await waitFor(() => expect(cellsEdit).toHaveBeenCalledTimes(1));
    const request = cellsEdit.mock.calls[0]?.[0] as CellEditRequest;
    expect(request.edits.map((edit) => [edit.periodId, edit.value])).toEqual([
      ['q1', 10],
      ['q2', 20],
    ]);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('2 applied, 2 skipped, 0 rejected'),
    );
    expect(await cellNamed(/^Units for Laptops, Q1 2026: 10/)).toBeInTheDocument();
  });

  it('reports a failed paste as an error', async () => {
    const user = userEvent.setup();
    mount(() => ({
      versions: { model: 4, scenario: 10 },
      applied: [],
      rejected: [{ index: 0, reason: 'validation', message: 'Not valid' }],
    }));
    await select(user, /^Units for Laptops, Q1 2026: 200/);
    await user.paste('10');
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('0 applied, 0 skipped, 1 rejected'),
    );
    expect(await cellNamed(/^Units for Laptops, Q1 2026: 200/)).toBeInTheDocument();
  });
});
