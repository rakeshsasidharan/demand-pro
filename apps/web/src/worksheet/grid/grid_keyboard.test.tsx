import type { TimeColumn } from '@demandpro/hierarchy';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useSyncExternalStore } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { useStore } from 'zustand';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TREE_COLUMN_KEY, type InteractionStore } from '../interaction_store';
import { attributeSetup } from '../attribute_test_support';
import type { AttributeWorksheetController } from '../attribute_worksheet_controller';
import { WorksheetGrid, type GridCell, type GridEditing, type GridLabels } from './worksheet_grid';

// jsdom has no layout; the virtualizer needs a size for the scroll element.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 280,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  });
  Element.prototype.getBoundingClientRect = () =>
    ({ width: 800, height: 280, top: 0, left: 0, right: 800, bottom: 280, x: 0, y: 0 }) as DOMRect;
});

const TURIN = [{ attributeId: 'family', valueId: 'turin' }];
const ALTOS_UNITS = 'family:turin/vendor:altos#units';

/** The fixture with Turin expanded: Altos and Beta collapsed under it, then Genoa collapsed. */
function setup() {
  const world = attributeSetup();
  world.controller.toggleRow(TURIN);
  return world;
}

const LABELS: GridLabels = {
  rowAttributes: setup().controller.getViewModel().rowAttributes,
  measureName: (id) => `Measure ${id}`,
  dimensionName: (id) => id,
  pathName: (path) => (path.length === 0 ? 'All' : path.map((step) => step.valueId).join(', ')),
  periodName: (column: TimeColumn) => column.periodId,
  nonDimensionedHint: (ids) => `Not broken down by ${ids.join(', ')}`,
};

const LOADED: GridCell = {
  text: '10',
  isNull: false,
  editable: true,
  reason: undefined,
  aggregate: false,
  locked: false,
  rejection: undefined,
  pending: false,
  flags: 0,
};

/** The grid wired to a real controller and interaction store, as the grid view wires it. */
function Harness({
  controller,
  interaction,
  editing,
}: {
  controller: AttributeWorksheetController;
  interaction: InteractionStore;
  editing?: GridEditing;
}) {
  const model = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.getViewModel(),
  );
  const focus = useStore(interaction, (state) => state.focus);
  const revealed = useStore(interaction, (state) => state.revealed);
  return (
    <WorksheetGrid
      model={model}
      labels={LABELS}
      cellAt={() => LOADED}
      selected={focus}
      revealed={revealed}
      onViewportChange={() => undefined}
      onToggleRow={(path) => controller.toggleRow(path)}
      onTogglePeriod={(path) => controller.togglePeriod(path)}
      onSelectCell={(cell) => interaction.getState().selectCell(cell)}
      onFocusTreeCell={(rowKey) =>
        interaction.getState().focusCell({ rowKey, columnKey: TREE_COLUMN_KEY })
      }
      onCommand={(command, pageSize) => controller.runGridCommand(command, pageSize)}
      editing={editing}
    />
  );
}

function mount(editing?: GridEditing) {
  const context = setup();
  const user = userEvent.setup();
  const view = render(
    <TooltipProvider>
      <button type="button">Before</button>
      <Harness
        controller={context.controller}
        interaction={context.interaction}
        {...(editing === undefined ? {} : { editing })}
      />
      <button type="button">After</button>
    </TooltipProvider>,
  );
  return { ...context, ...view, user };
}

const active = () => document.activeElement as HTMLElement;

describe('grid keyboard navigation', () => {
  it('is a single tab stop: Tab reaches the first row and Tab again leaves the grid', async () => {
    const { user, interaction } = mount();
    const grid = screen.getByRole('grid', { name: 'Worksheet' });
    const stops = [...grid.querySelectorAll('[tabindex="0"]')];
    expect(stops).toHaveLength(1);
    // Chevrons are for the mouse; the tree cell is the keyboard's place.
    for (const chevron of screen.getAllByRole('button', { name: /^(Expand|Collapse) / })) {
      expect(chevron).toHaveAttribute('tabindex', '-1');
    }
    await user.click(screen.getByRole('button', { name: 'Before' }));
    await user.tab();
    expect(active()).toHaveAttribute('data-row-key', '');
    expect(interaction.getState().focus).toEqual({
      rowKey: '',
      columnKey: TREE_COLUMN_KEY,
    });
    await user.tab();
    expect(active()).toHaveTextContent('After');
    // Shift+Tab comes back to the cell that had focus.
    await user.tab({ shift: true });
    expect(active()).toHaveAttribute('data-row-key', '');
  });

  it('does not pull focus back into the grid after Tab left it', async () => {
    const { user, interaction } = mount();
    await user.click(screen.getByRole('button', { name: 'Before' }));
    await user.tab();
    await user.tab();
    expect(active()).toHaveTextContent('After');
    // A focus move that lands after Tab left (a jump still rendering) must not steal focus.
    act(() => {
      interaction.getState().setFocus({ rowKey: '', columnKey: TREE_COLUMN_KEY });
    });
    expect(active()).toHaveTextContent('After');
  });

  it('moves through the tree column, expanding and collapsing with the arrows', async () => {
    const { user } = mount();
    await user.click(screen.getByRole('rowheader', { name: 'All, expanded' }));
    expect(active()).toHaveAttribute('data-row-key', '');
    await user.keyboard('{ArrowDown}');
    expect(active()).toBe(
      screen.getByRole('rowheader', { name: 'Turin, server Family, expanded' }),
    );
    await user.click(screen.getByRole('rowheader', { name: 'Genoa, server Family, collapsed' }));
    const genoa = active();
    expect(genoa).toHaveAttribute('data-row-key', 'family:genoa');
    await user.keyboard('{ArrowRight}');
    expect(genoa).toHaveAttribute('aria-expanded', 'true');
    // Focus stays on the expanded row.
    expect(active()).toHaveAttribute('data-row-key', 'family:genoa');
    await user.keyboard('{ArrowRight}');
    expect(active()).toHaveAttribute('data-row-key', 'family:genoa/vendor:altos');
    await user.keyboard('{ArrowLeft}');
    expect(active()).toHaveAttribute('data-row-key', 'family:genoa');
    await user.keyboard('{ArrowLeft}');
    expect(active()).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{Enter}');
    expect(active()).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard(' ');
    expect(active()).toHaveAttribute('aria-expanded', 'false');
  });

  it('moves from a measure label into its value cells and between cells', async () => {
    const { user, interaction } = mount();
    act(() =>
      interaction.getState().focusCell({
        rowKey: ALTOS_UNITS,
        columnKey: TREE_COLUMN_KEY,
      }),
    );
    await waitFor(() => expect(active()).toHaveAttribute('data-row-key', ALTOS_UNITS));
    await user.keyboard('{ArrowRight}');
    expect(active()).toHaveAttribute('role', 'gridcell');
    expect(active()).toHaveAttribute('aria-selected', 'true');
    expect(active()).toHaveAccessibleName('Measure units for turin, altos, q1: 10, editable');
    await user.keyboard('{ArrowDown}');
    expect(active()).toHaveAccessibleName('Measure capacity for turin, altos, q1: 10, editable');
    await user.keyboard('{Tab}');
    expect(active()).toHaveAccessibleName('Measure capacity for turin, altos, q2: 10, editable');
    // Tab skips the Beta group row, which has no cells.
    await user.keyboard('{Tab}');
    expect(active()).toHaveAccessibleName('Measure units for turin, beta, q1: 10, editable');
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(active()).toHaveAccessibleName('Measure capacity for turin, altos, q2: 10, editable');
    await user.keyboard('{Home}');
    expect(active()).toHaveAccessibleName('Measure capacity for turin, altos, q1: 10, editable');
    await user.keyboard('{ArrowLeft}');
    expect(active()).toHaveAttribute('data-row-key', 'family:turin/vendor:altos#capacity');
    expect(active()).toHaveAttribute('role', 'rowheader');
    // Only the focused cell is a tab stop.
    expect(
      screen.getByRole('grid', { name: 'Worksheet' }).querySelectorAll('[tabindex="0"]'),
    ).toHaveLength(1);
  });

  it('expands and collapses periods and rows from a value cell with Alt and an arrow', async () => {
    const { user, interaction, controller } = mount();
    act(() =>
      interaction.getState().selectCell({
        rowKey: ALTOS_UNITS,
        columnKey: 't:q2',
      }),
    );
    await waitFor(() => expect(active()).toHaveAttribute('data-column-key', 't:q2'));
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(controller.getViewModel().columns.map((column) => column.key)).toContain('t:w3');
    await waitFor(() => expect(active()).toHaveAttribute('data-column-key', 't:w3'));
    expect(screen.getByRole('columnheader', { name: 'Q2, expanded' })).toBeInTheDocument();
    await user.keyboard('{Alt>}{ArrowLeft}{/Alt}');
    await waitFor(() => expect(active()).toHaveAttribute('data-column-key', 't:q2'));
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await waitFor(() =>
      expect(active()).toHaveAttribute(
        'data-row-key',
        'family:turin/vendor:altos/server.main:t1#units',
      ),
    );
    expect(active()).toHaveAttribute('data-column-key', 't:q2');
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await waitFor(() => expect(active()).toHaveAttribute('data-row-key', ALTOS_UNITS));
  });

  it('prevents the browser default of the keys it handles, but not of Tab out of the grid', () => {
    const { interaction } = mount();
    act(() =>
      interaction.getState().selectCell({
        rowKey: 'family:genoa#capacity',
        columnKey: 't:q2',
      }),
    );
    const target = active();
    const alt = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => void target.dispatchEvent(alt));
    // Alt+← must not go back in the browser's history.
    expect(alt.defaultPrevented).toBe(true);
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => void target.dispatchEvent(tab));
    expect(tab.defaultPrevented).toBe(false);
  });

  it('still opens the editor with Enter and a digit, and leaves the editor keys to it', async () => {
    const onStart = vi.fn();
    const editing: GridEditing = {
      cell: undefined,
      draft: '',
      selectAll: false,
      error: undefined,
      notice: undefined,
      onStart,
      onDraftChange: vi.fn(),
      onCommit: vi.fn(),
      onCancel: vi.fn(),
    };
    const { user, interaction } = mount(editing);
    const address = { rowKey: ALTOS_UNITS, columnKey: 't:q1' };
    act(() => interaction.getState().selectCell(address));
    await waitFor(() => expect(active()).toHaveAttribute('data-column-key', 't:q1'));
    await user.keyboard('{Enter}');
    expect(onStart).toHaveBeenLastCalledWith(address);
    await user.keyboard('7');
    expect(onStart).toHaveBeenLastCalledWith(address, '7');
    // The arrows still navigate.
    await user.keyboard('{ArrowRight}');
    expect(interaction.getState().focus).toEqual({ ...address, columnKey: 't:q2' });
  });

  it('focuses the tree cell of a row when its label is clicked, and not its chevron', async () => {
    const { user, interaction } = mount();
    await user.click(screen.getByRole('button', { name: 'Expand Genoa' }));
    expect(screen.getByRole('rowheader', { name: 'Genoa, server Family, expanded' })).toBe(
      active(),
    );
    expect(interaction.getState().focus).toEqual({
      rowKey: 'family:genoa',
      columnKey: TREE_COLUMN_KEY,
    });
  });

  it('draws a visible focus ring on every focusable cell', () => {
    mount();
    const grid = screen.getByRole('grid', { name: 'Worksheet' });
    const focusable = [...grid.querySelectorAll<HTMLElement>('[data-column-key]')];
    expect(focusable.length).toBeGreaterThan(0);
    for (const element of focusable) {
      expect(element.className).toContain('focus-visible:ring-2');
      expect(element.className).toContain('focus-visible:ring-ring');
    }
  });
});
