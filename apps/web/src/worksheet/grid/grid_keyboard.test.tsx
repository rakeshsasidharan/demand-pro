import type { MemberRow, NodePath, TimeColumn } from '@demandpro/hierarchy';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useSyncExternalStore } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { useStore } from 'zustand';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TREE_COLUMN_KEY, type InteractionStore } from '../interaction_store';
import { setup } from '../test_support';
import type { WorksheetController } from '../worksheet_controller';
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

const LABELS: GridLabels = {
  dimensionOrder: ['product', 'location'],
  memberName: (row: MemberRow) => row.memberId.toUpperCase(),
  measureName: (id) => `Measure ${id}`,
  dimensionName: (id) => id,
  pathName: (path: NodePath) => path.map((node) => node.memberId).join(', '),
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
};

/** The grid wired to a real controller and interaction store, as the grid view wires it. */
function Harness({
  controller,
  interaction,
  editing,
}: {
  controller: WorksheetController;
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
      onToggleMember={(path) => controller.toggleMember(path)}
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
    expect(active()).toHaveAttribute('data-row-key', 'product:all');
    expect(interaction.getState().focus).toEqual({
      rowKey: 'product:all',
      columnKey: TREE_COLUMN_KEY,
    });
    await user.tab();
    expect(active()).toHaveTextContent('After');
    // Shift+Tab comes back to the cell that had focus.
    await user.tab({ shift: true });
    expect(active()).toHaveAttribute('data-row-key', 'product:all');
  });

  it('does not pull focus back into the grid after Tab left it', async () => {
    const { user, interaction } = mount();
    await user.click(screen.getByRole('button', { name: 'Before' }));
    await user.tab();
    await user.tab();
    expect(active()).toHaveTextContent('After');
    // A focus move that lands after Tab left (a jump still rendering) must not steal focus.
    act(() => {
      interaction.getState().setFocus({ rowKey: 'product:all', columnKey: TREE_COLUMN_KEY });
    });
    expect(active()).toHaveTextContent('After');
  });

  it('moves through the tree column, expanding and collapsing with the arrows', async () => {
    const { user } = mount();
    await user.click(screen.getByRole('rowheader', { name: 'ALL, product, expanded' }));
    expect(active()).toHaveAttribute('data-row-key', 'product:all');
    await user.keyboard('{ArrowDown}');
    const laptops = screen.getByRole('rowheader', { name: 'LAPTOPS, product, collapsed' });
    expect(active()).toBe(laptops);
    await user.keyboard('{ArrowRight}');
    expect(laptops).toHaveAttribute('aria-expanded', 'true');
    // Focus stays on the expanded row.
    expect(active()).toHaveAttribute('data-row-key', 'product:laptops');
    await user.keyboard('{ArrowRight}');
    expect(active()).toHaveAttribute('data-row-key', 'product:a');
    await user.keyboard('{ArrowLeft}');
    expect(active()).toHaveAttribute('data-row-key', 'product:laptops');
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
        rowKey: 'product:laptops/location:east#units',
        columnKey: TREE_COLUMN_KEY,
      }),
    );
    await waitFor(() =>
      expect(active()).toHaveAttribute('data-row-key', 'product:laptops/location:east#units'),
    );
    await user.keyboard('{ArrowRight}');
    expect(active()).toHaveAttribute('role', 'gridcell');
    expect(active()).toHaveAttribute('aria-selected', 'true');
    expect(active()).toHaveAccessibleName('Measure units for laptops, east, q1: 10, editable');
    await user.keyboard('{ArrowDown}');
    expect(active()).toHaveAccessibleName('Measure units for laptops, west, q1: 10, editable');
    await user.keyboard('{Tab}');
    expect(active()).toHaveAccessibleName('Measure units for laptops, west, q2: 10, editable');
    await user.keyboard('{Tab}');
    expect(active()).toHaveAccessibleName('Measure units for desktops, east, q1: 10, editable');
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(active()).toHaveAccessibleName('Measure units for laptops, west, q2: 10, editable');
    await user.keyboard('{Home}');
    expect(active()).toHaveAccessibleName('Measure units for laptops, west, q1: 10, editable');
    await user.keyboard('{ArrowLeft}');
    expect(active()).toHaveAttribute('data-row-key', 'product:laptops/location:west#units');
    expect(active()).toHaveAttribute('role', 'rowheader');
    // Only the focused cell is a tab stop.
    expect(
      screen.getByRole('grid', { name: 'Worksheet' }).querySelectorAll('[tabindex="0"]'),
    ).toHaveLength(1);
  });

  it('expands and collapses periods and members from a value cell with Alt and an arrow', async () => {
    const { user, interaction, controller } = mount();
    act(() =>
      interaction.getState().selectCell({
        rowKey: 'product:laptops/location:east#units',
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
      expect(active()).toHaveAttribute('data-row-key', 'product:laptops/location:x#units'),
    );
    expect(active()).toHaveAttribute('data-column-key', 't:q2');
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await waitFor(() =>
      expect(active()).toHaveAttribute('data-row-key', 'product:laptops/location:east#units'),
    );
  });

  it('prevents the browser default of the keys it handles, but not of Tab out of the grid', () => {
    const { interaction } = mount();
    act(() =>
      interaction.getState().selectCell({
        rowKey: 'product:desktops/location:west#units',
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
    const address = { rowKey: 'product:laptops/location:east#units', columnKey: 't:q1' };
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
    await user.click(screen.getByRole('button', { name: 'Expand LAPTOPS' }));
    expect(screen.getByRole('rowheader', { name: 'LAPTOPS, product, expanded' })).toBe(active());
    expect(interaction.getState().focus).toEqual({
      rowKey: 'product:laptops',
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
