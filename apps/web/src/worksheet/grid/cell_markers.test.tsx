import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { attributeSetup as setup } from '../attribute_test_support';
import type { CellMenuState } from '../cell_editor';
import {
  FLAG_ALL_HELD,
  FLAG_ALL_OVERRIDDEN,
  FLAG_SOME_HELD,
  FLAG_SOME_OVERRIDDEN,
} from '../cell_flags';
import type { GridMenu } from '../cell_menu';
import { WorksheetGrid, type GridCell, type GridLabels } from './worksheet_grid';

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
  rowAttributes: setup().controller.getViewModel().rowAttributes,
  measureName: () => 'Consensus Forecast',
  dimensionName: (id) => id,
  pathName: (path) => (path.length === 0 ? 'All' : path.map((step) => step.valueId).join(', ')),
  periodName: (column) => column.periodId,
  nonDimensionedHint: (ids) => `Not broken down by ${ids.join(', ')}`,
};

const CELL: GridCell = {
  text: '1,250',
  isNull: false,
  editable: true,
  reason: undefined,
  aggregate: false,
  locked: false,
  rejection: undefined,
  pending: false,
  flags: 0,
};

function mount(cell: Partial<GridCell>, props: Partial<Parameters<typeof WorksheetGrid>[0]> = {}) {
  const { controller } = setup();
  const model = controller.getViewModel();
  return render(
    <TooltipProvider>
      <WorksheetGrid
        model={model}
        labels={LABELS}
        cellAt={() => ({ ...CELL, ...cell })}
        onViewportChange={vi.fn()}
        onToggleRow={vi.fn()}
        onTogglePeriod={vi.fn()}
        onSelectCell={vi.fn()}
        {...props}
      />
    </TooltipProvider>,
  );
}

const COMBINATIONS: ReadonlyArray<{
  label: string;
  flags: number;
  override: 'all' | 'some' | undefined;
  hold: 'all' | 'some' | undefined;
  words: string;
}> = [
  { label: 'no marker', flags: 0, override: undefined, hold: undefined, words: '' },
  {
    label: 'overridden',
    flags: FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN,
    override: 'all',
    hold: undefined,
    words: ', overridden',
  },
  {
    label: 'partly overridden',
    flags: FLAG_SOME_OVERRIDDEN,
    override: 'some',
    hold: undefined,
    words: ', partly overridden',
  },
  {
    label: 'held',
    flags: FLAG_SOME_HELD | FLAG_ALL_HELD,
    override: undefined,
    hold: 'all',
    words: ', held',
  },
  {
    label: 'partly held',
    flags: FLAG_SOME_HELD,
    override: undefined,
    hold: 'some',
    words: ', partly held',
  },
  {
    label: 'overridden and held',
    flags: FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN | FLAG_SOME_HELD | FLAG_ALL_HELD,
    override: 'all',
    hold: 'all',
    words: ', overridden, held',
  },
  {
    label: 'partly overridden and partly held',
    flags: FLAG_SOME_OVERRIDDEN | FLAG_SOME_HELD,
    override: 'some',
    hold: 'some',
    words: ', partly overridden, partly held',
  },
  {
    label: 'overridden and partly held',
    flags: FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN | FLAG_SOME_HELD,
    override: 'all',
    hold: 'some',
    words: ', overridden, partly held',
  },
];

describe('cell markers', () => {
  it.each(COMBINATIONS)(
    'draws the glyphs of a $label cell and says so in its name',
    ({ flags, override, hold, words }) => {
      mount({ flags });
      const cell = screen.getAllByRole('gridcell', {
        name: new RegExp(`: 1,250${words}, editable$`),
      })[0] as HTMLElement;
      const triangle = cell.querySelector('[data-glyph="override"]');
      const pin = cell.querySelector('[data-glyph="hold"]');
      expect(triangle?.getAttribute('data-coverage') ?? undefined).toBe(override);
      expect(pin?.getAttribute('data-coverage') ?? undefined).toBe(hold);
      // Filled for all, outlined for some.
      if (triangle !== null) {
        expect(triangle.getAttribute('class')).toContain(
          override === 'all' ? 'fill-current' : 'fill-none',
        );
      }
      if (pin !== null) {
        expect(pin.getAttribute('class')).toContain(hold === 'all' ? 'fill-current' : 'fill-none');
      }
    },
  );

  it('colours the glyphs with the theme tokens and hides them from assistive technology', () => {
    mount({ flags: FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN | FLAG_SOME_HELD | FLAG_ALL_HELD });
    const cell = screen.getAllByRole('gridcell', { name: /overridden, held, editable$/ })[0]!;
    const triangle = cell.querySelector('[data-glyph="override"]');
    const pin = cell.querySelector('[data-glyph="hold"]');
    expect(triangle?.getAttribute('class')).toContain('text-cell-override');
    expect(pin?.getAttribute('class')).toContain('text-cell-hold');
    expect(triangle).toHaveAttribute('aria-hidden', 'true');
    expect(pin).toHaveAttribute('aria-hidden', 'true');
  });

  it('puts the triangle at the top right and the pin at the top left', () => {
    mount({ flags: FLAG_SOME_OVERRIDDEN | FLAG_SOME_HELD });
    const cell = screen.getAllByRole('gridcell', { name: /partly overridden, partly held/ })[0]!;
    expect(cell.querySelector('[data-glyph="override"]')?.getAttribute('class')).toContain(
      'top-0 right-0',
    );
    expect(cell.querySelector('[data-glyph="hold"]')?.getAttribute('class')).toContain(
      'top-0 left-0.5',
    );
  });

  it('explains the markers in the tooltip, after the reason the cell is read-only', () => {
    mount({ flags: FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN | FLAG_SOME_HELD });
    expect(screen.getAllByRole('gridcell', { name: /overridden, partly held/ })[0]).toHaveAttribute(
      'title',
      'Override: 1,250 · Some cells below are held',
    );
    mount({ flags: FLAG_SOME_HELD | FLAG_ALL_HELD, editable: false, reason: 'Calculated' });
    expect(screen.getAllByRole('gridcell', { name: /, held, read-only$/ })[0]).toHaveAttribute(
      'title',
      'Calculated · Held: excluded from spreads',
    );
  });

  it('names a locked cell locked, after its markers', () => {
    mount({ flags: FLAG_SOME_OVERRIDDEN | FLAG_ALL_OVERRIDDEN, locked: true });
    expect(
      screen.getAllByRole('gridcell', { name: /: 1,250, overridden, locked, read-only$/ }).length,
    ).toBeGreaterThan(0);
  });

  it('repaints a cell whose flags changed', () => {
    const view = mount({ flags: 0 });
    expect(screen.queryAllByRole('gridcell', { name: /held/ })).toHaveLength(0);
    const { controller } = setup();
    view.rerender(
      <TooltipProvider>
        <WorksheetGrid
          model={controller.getViewModel()}
          labels={LABELS}
          cellAt={() => ({ ...CELL, flags: FLAG_SOME_HELD | FLAG_ALL_HELD })}
          onViewportChange={vi.fn()}
          onToggleRow={vi.fn()}
          onTogglePeriod={vi.fn()}
        />
      </TooltipProvider>,
    );
    expect(screen.getAllByRole('gridcell', { name: /, held, editable$/ }).length).toBeGreaterThan(
      0,
    );
  });
});

const MENU_STATE: CellMenuState = {
  editable: true,
  clearOverride: 'enabled',
  canHold: true,
  canRelease: true,
};

function menuProps(state: Partial<CellMenuState> = {}) {
  const menu: GridMenu = {
    stateAt: vi.fn(() => ({ ...MENU_STATE, ...state })),
    onAction: vi.fn(),
  };
  return menu;
}

describe('cell context menu', () => {
  it('opens on a right click on a value cell and lists the actions of UI spec §5.3', async () => {
    const user = userEvent.setup();
    const menu = menuProps();
    mount({}, { menu });
    const cell = screen.getAllByRole('gridcell')[0] as HTMLElement;
    await user.pointer({ keys: '[MouseRight]', target: cell });
    const list = await screen.findByRole('menu', { name: 'Cell actions' });
    expect(
      within(list)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([
      'Edit with reason…',
      'Clear override',
      'Hold',
      'Release hold',
      'Show history…',
      'CopyCtrl+C',
      'PasteCtrl+V',
    ]);
    expect(menu.stateAt).toHaveBeenCalledWith(
      expect.objectContaining({ rowKey: cell.dataset.rowKey, columnKey: cell.dataset.columnKey }),
    );
  });

  it('hides Clear override for a measure without overrides and disables what the cell does not allow', async () => {
    const user = userEvent.setup();
    mount(
      {},
      {
        menu: menuProps({
          clearOverride: 'hidden',
          canRelease: false,
          editable: false,
        }),
      },
    );
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getAllByRole('gridcell')[0] as HTMLElement,
    });
    const list = await screen.findByRole('menu', { name: 'Cell actions' });
    expect(within(list).queryByRole('menuitem', { name: 'Clear override' })).toBeNull();
    expect(within(list).queryByRole('menuitem', { name: 'Release hold' })).toBeNull();
    expect(within(list).getByRole('menuitem', { name: 'Edit with reason…' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(list).getByRole('menuitem', { name: /Paste/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(list).getByRole('menuitem', { name: 'Hold' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('disables Clear override when nothing below is overridden', async () => {
    const user = userEvent.setup();
    mount({}, { menu: menuProps({ clearOverride: 'disabled' }) });
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getAllByRole('gridcell')[0] as HTMLElement,
    });
    expect(await screen.findByRole('menuitem', { name: 'Clear override' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('runs the chosen action once the menu has closed, with the cell it was opened on', async () => {
    const user = userEvent.setup();
    const menu = menuProps();
    mount({}, { menu });
    const cell = screen.getAllByRole('gridcell')[0] as HTMLElement;
    await user.pointer({ keys: '[MouseRight]', target: cell });
    await user.click(await screen.findByRole('menuitem', { name: 'Show history…' }));
    await waitFor(() => expect(menu.onAction).toHaveBeenCalledTimes(1));
    expect(menu.onAction).toHaveBeenCalledWith(
      'history',
      { rowKey: cell.dataset.rowKey, columnKey: cell.dataset.columnKey },
      expect.any(HTMLElement),
    );
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('gives the keyboard back to the cell when the menu is dismissed without a choice', async () => {
    const user = userEvent.setup();
    const menu = menuProps();
    mount({}, { menu });
    const cell = screen.getAllByRole('gridcell')[0] as HTMLElement;
    await user.pointer({ keys: '[MouseRight]', target: cell });
    await screen.findByRole('menu');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(menu.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(cell).toHaveFocus());
  });

  it.each([
    ['the Menu key', '{ContextMenu}'],
    ['Shift+F10', '{Shift>}{F10}{/Shift}'],
  ])('opens from the focused cell with %s', async (_, keys) => {
    const user = userEvent.setup();
    mount({}, { menu: menuProps() });
    const cell = screen.getAllByRole('gridcell')[0] as HTMLElement;
    cell.focus();
    await user.keyboard(keys);
    expect(await screen.findByRole('menu', { name: 'Cell actions' })).toBeInTheDocument();
  });

  it.each([
    ['Edit with reason…', 'edit_with_reason'],
    ['Clear override', 'clear_override'],
    ['Hold', 'hold'],
    ['Release hold', 'release_hold'],
    ['Show history…', 'history'],
    ['Copy', 'copy'],
    ['Paste', 'paste'],
  ])('reaches %s with the arrow keys and runs it with Enter', async (label, action) => {
    const user = userEvent.setup();
    const menu = menuProps();
    mount({}, { menu });
    const cell = screen.getAllByRole('gridcell')[0] as HTMLElement;
    cell.focus();
    await user.keyboard('{ContextMenu}');
    const item = await screen.findByRole('menuitem', { name: new RegExp(`^${label}`) });
    for (let presses = 0; presses < 10 && item !== document.activeElement; presses += 1) {
      await user.keyboard('{ArrowDown}');
    }
    expect(item).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(menu.onAction).toHaveBeenCalledWith(action, expect.anything(), cell),
    );
    // The cell has the keyboard again.
    await waitFor(() => expect(cell).toHaveFocus());
  });

  it('offers no menu on group rows, headers or cells still loading', async () => {
    const user = userEvent.setup();
    const menu = menuProps();
    mount({}, { menu });
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getByRole('rowheader', { name: /^All/ }),
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(menu.stateAt).not.toHaveBeenCalled();
  });

  it('has no menu at all without the menu prop', async () => {
    const user = userEvent.setup();
    mount({});
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getAllByRole('gridcell')[0] as HTMLElement,
    });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
