import { describe, expect, it } from 'vitest';
import { TREE_COLUMN_KEY, type CellAddress } from './interaction_store';
import {
  GridNavigator,
  KEYBOARD_MAP,
  commandForKey,
  type GridCommand,
  type KeyInput,
} from './keyboard_navigation';
import { LOCATION, PRODUCT, setup } from './test_support';

const key = (value: string, modifiers: Partial<Omit<KeyInput, 'key'>> = {}): KeyInput => ({
  key: value,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...modifiers,
});

// The default view of the fixture, by row index:
//  0 product:all (expanded)              7 product:desktops
//  1 product:laptops (collapsed)         8 desktops/location:all (expanded)
//  2 laptops/location:all (expanded)     9 desktops/location:east
//  3 laptops/location:east (collapsed)  10 desktops/location:east#units
//  4 laptops/location:east#units        11 desktops/location:west
//  5 laptops/location:west              12 desktops/location:west#units
//  6 laptops/location:west#units
// Columns: t:q1, t:q2.
const ROW = {
  all: 'product:all',
  laptops: 'product:laptops',
  laptopsAll: 'product:laptops/location:all',
  laptopsEast: 'product:laptops/location:east',
  laptopsEastUnits: 'product:laptops/location:east#units',
  laptopsWestUnits: 'product:laptops/location:west#units',
  desktopsEastUnits: 'product:desktops/location:east#units',
  desktopsWestUnits: 'product:desktops/location:west#units',
} as const;

const tree = (rowKey: string): CellAddress => ({ rowKey, columnKey: TREE_COLUMN_KEY });
const cell = (rowKey: string, columnKey: string): CellAddress => ({ rowKey, columnKey });

describe('commandForKey', () => {
  it('maps the arrows, Home, End and the page keys in both areas', () => {
    for (const area of ['tree', 'cell'] as const) {
      expect(commandForKey(key('ArrowUp'), area)).toBe('up');
      expect(commandForKey(key('ArrowDown'), area)).toBe('down');
      expect(commandForKey(key('ArrowLeft'), area)).toBe('left');
      expect(commandForKey(key('ArrowRight'), area)).toBe('right');
      expect(commandForKey(key('Home'), area)).toBe('rowStart');
      expect(commandForKey(key('End'), area)).toBe('rowEnd');
      expect(commandForKey(key('Home', { ctrlKey: true }), area)).toBe('gridStart');
      expect(commandForKey(key('End', { metaKey: true }), area)).toBe('gridEnd');
      expect(commandForKey(key('PageUp'), area)).toBe('pageUp');
      expect(commandForKey(key('PageDown'), area)).toBe('pageDown');
    }
  });

  it('moves between cells with Tab and Shift+Tab, and lets Tab leave the tree column', () => {
    expect(commandForKey(key('Tab'), 'cell')).toBe('next');
    expect(commandForKey(key('Tab', { shiftKey: true }), 'cell')).toBe('previous');
    expect(commandForKey(key('Tab'), 'tree')).toBeUndefined();
    expect(commandForKey(key('Tab', { shiftKey: true }), 'tree')).toBeUndefined();
  });

  it('toggles a member with Enter or Space in the tree column only', () => {
    expect(commandForKey(key('Enter'), 'tree')).toBe('toggleMember');
    expect(commandForKey(key(' '), 'tree')).toBe('toggleMember');
    // In a value cell, Enter opens the editor; the grid handles that before commands.
    expect(commandForKey(key('Enter'), 'cell')).toBeUndefined();
    expect(commandForKey(key(' '), 'cell')).toBeUndefined();
  });

  it('expands and collapses periods and members with Alt and an arrow in a value cell', () => {
    expect(commandForKey(key('ArrowRight', { altKey: true }), 'cell')).toBe('expandPeriod');
    expect(commandForKey(key('ArrowLeft', { altKey: true }), 'cell')).toBe('collapsePeriod');
    expect(commandForKey(key('ArrowDown', { altKey: true }), 'cell')).toBe('expandMember');
    expect(commandForKey(key('ArrowUp', { altKey: true }), 'cell')).toBe('collapseMember');
    expect(commandForKey(key('ArrowRight', { altKey: true }), 'tree')).toBeUndefined();
    expect(commandForKey(key('ArrowRight', { altKey: true, ctrlKey: true }), 'cell')).toBe(
      undefined,
    );
  });

  it('extends the selection with Shift and an arrow in a value cell', () => {
    expect(commandForKey(key('ArrowUp', { shiftKey: true }), 'cell')).toBe('extendUp');
    expect(commandForKey(key('ArrowDown', { shiftKey: true }), 'cell')).toBe('extendDown');
    expect(commandForKey(key('ArrowLeft', { shiftKey: true }), 'cell')).toBe('extendLeft');
    expect(commandForKey(key('ArrowRight', { shiftKey: true }), 'cell')).toBe('extendRight');
  });

  it('leaves other keys, Shift+arrows in the tree and Ctrl/Cmd shortcuts to the browser and the app', () => {
    expect(commandForKey(key('a'), 'cell')).toBeUndefined();
    expect(commandForKey(key('ArrowDown', { shiftKey: true }), 'tree')).toBeUndefined();
    expect(commandForKey(key('f', { ctrlKey: true }), 'cell')).toBeUndefined();
    expect(commandForKey(key('c', { metaKey: true }), 'tree')).toBeUndefined();
    expect(commandForKey(key('Home', { ctrlKey: true, shiftKey: true }), 'cell')).toBeUndefined();
  });

  it('documents every key the map lists in the help', () => {
    const actions = KEYBOARD_MAP.flatMap((section) => section.entries.map((entry) => entry.action));
    expect(actions).toContain('Expand or collapse the period');
    expect(actions).toContain('Expand or collapse the innermost member');
    expect(actions).toContain('Collapse, or move to the parent');
    expect(KEYBOARD_MAP.map((section) => section.title)).toEqual([
      'Value cell',
      'Tree column',
      'Anywhere',
    ]);
  });
});

describe('GridNavigator.move', () => {
  const navigator = new GridNavigator(
    new Map([
      ['product', PRODUCT],
      ['location', LOCATION],
    ]),
  );
  const model = setup().controller.getViewModel();
  const move = (from: CellAddress, command: GridCommand, pageSize = 5) =>
    navigator.move(model, from, command, pageSize);

  it('moves up and down every row in the tree column, stopping at the ends', () => {
    expect(move(tree(ROW.all), 'down')).toEqual(tree(ROW.laptops));
    expect(move(tree(ROW.laptops), 'up')).toEqual(tree(ROW.all));
    expect(move(tree(ROW.all), 'up')).toEqual(tree(ROW.all));
    expect(move(tree(ROW.desktopsWestUnits), 'down')).toEqual(tree(ROW.desktopsWestUnits));
    expect(move(tree(ROW.all), 'gridEnd')).toEqual(tree(ROW.desktopsWestUnits));
    expect(move(tree(ROW.desktopsWestUnits), 'gridStart')).toEqual(tree(ROW.all));
    expect(move(tree(ROW.all), 'pageDown')).toEqual(
      tree(ROW.laptopsWestUnits.replace('#units', '')),
    );
    expect(move(tree(ROW.laptops), 'pageUp')).toEqual(tree(ROW.all));
  });

  it('moves right to the first child row and left to the parent row in the tree column', () => {
    // An inner dimension's root sits under the outer member it is nested in.
    expect(move(tree(ROW.laptopsAll), 'right')).toEqual(tree(ROW.laptopsEast));
    expect(move(tree(ROW.laptopsEast), 'right')).toEqual(tree(ROW.laptopsEastUnits));
    expect(move(tree(ROW.laptopsEast), 'left')).toEqual(tree(ROW.laptopsAll));
    expect(move(tree(ROW.laptopsAll), 'left')).toEqual(tree(ROW.laptops));
    expect(move(tree(ROW.laptops), 'left')).toEqual(tree(ROW.all));
    // A top-level root has no parent, and a row whose next row is not its child has no child.
    expect(move(tree(ROW.all), 'left')).toEqual(tree(ROW.all));
    expect(move(tree('product:laptops/location:west'), 'right')).toEqual(
      tree(ROW.laptopsWestUnits),
    );
    expect(move(tree(ROW.laptopsEastUnits), 'down')).toEqual(tree('product:laptops/location:west'));
  });

  it('moves from a measure row label to its member row or into its first and last cells', () => {
    expect(move(tree(ROW.laptopsEastUnits), 'left')).toEqual(tree(ROW.laptopsEast));
    expect(move(tree(ROW.laptopsEastUnits), 'right')).toEqual(cell(ROW.laptopsEastUnits, 't:q1'));
    expect(move(tree(ROW.laptopsEastUnits), 'rowEnd')).toEqual(cell(ROW.laptopsEastUnits, 't:q2'));
    expect(move(tree(ROW.laptopsEast), 'rowEnd')).toEqual(tree(ROW.laptopsEast));
  });

  it('moves between value cells, skipping member rows, and into the tree column', () => {
    const from = cell(ROW.laptopsEastUnits, 't:q1');
    expect(move(from, 'down')).toEqual(cell(ROW.laptopsWestUnits, 't:q1'));
    expect(move(from, 'up')).toEqual(from);
    expect(move(from, 'right')).toEqual(cell(ROW.laptopsEastUnits, 't:q2'));
    expect(move(cell(ROW.laptopsEastUnits, 't:q2'), 'right')).toEqual(
      cell(ROW.laptopsEastUnits, 't:q2'),
    );
    expect(move(from, 'left')).toEqual(tree(ROW.laptopsEastUnits));
    expect(move(from, 'rowEnd')).toEqual(cell(ROW.laptopsEastUnits, 't:q2'));
    expect(move(cell(ROW.laptopsEastUnits, 't:q2'), 'rowStart')).toEqual(from);
    expect(move(cell(ROW.desktopsWestUnits, 't:q1'), 'gridStart')).toEqual(from);
    expect(move(from, 'gridEnd')).toEqual(cell(ROW.desktopsWestUnits, 't:q2'));
  });

  it('pages by the given number of rows to the nearest measure row', () => {
    const from = cell(ROW.laptopsEastUnits, 't:q2');
    expect(move(from, 'pageDown', 5)).toEqual(cell(ROW.desktopsEastUnits, 't:q2'));
    expect(move(from, 'pageDown', 100)).toEqual(cell(ROW.desktopsWestUnits, 't:q2'));
    expect(move(cell(ROW.desktopsWestUnits, 't:q2'), 'pageUp', 100)).toEqual(from);
  });

  it('wraps Tab and Shift+Tab across rows and leaves the grid past either end', () => {
    expect(move(cell(ROW.laptopsEastUnits, 't:q1'), 'next')).toEqual(
      cell(ROW.laptopsEastUnits, 't:q2'),
    );
    expect(move(cell(ROW.laptopsEastUnits, 't:q2'), 'next')).toEqual(
      cell(ROW.laptopsWestUnits, 't:q1'),
    );
    expect(move(cell(ROW.laptopsWestUnits, 't:q1'), 'previous')).toEqual(
      cell(ROW.laptopsEastUnits, 't:q2'),
    );
    expect(move(cell(ROW.desktopsWestUnits, 't:q2'), 'next')).toBeUndefined();
    expect(move(cell(ROW.laptopsEastUnits, 't:q1'), 'previous')).toBeUndefined();
  });

  it('keeps a focus that is not in the grid', () => {
    expect(move(tree('gone'), 'down')).toEqual(tree('gone'));
    expect(move(cell(ROW.laptopsEastUnits, 't:gone'), 'down')).toEqual(
      cell(ROW.laptopsEastUnits, 't:gone'),
    );
  });
});

describe('WorksheetController.runGridCommand', () => {
  it('does nothing without a focus', () => {
    const { controller } = setup();
    expect(controller.runGridCommand('down')).toBe(false);
  });

  it('moves the focus and selects value cells', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(tree(ROW.laptopsEastUnits));
    expect(controller.runGridCommand('right')).toBe(true);
    expect(interaction.getState().focus).toEqual(cell(ROW.laptopsEastUnits, 't:q1'));
    expect(interaction.getState().selection?.anchor).toEqual(cell(ROW.laptopsEastUnits, 't:q1'));
    expect(controller.runGridCommand('left')).toBe(true);
    expect(interaction.getState().focus).toEqual(tree(ROW.laptopsEastUnits));
    expect(interaction.getState().selection).toBeUndefined();
  });

  it('lets Tab leave the grid past the last cell', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.desktopsWestUnits, 't:q2'));
    expect(controller.runGridCommand('next')).toBe(false);
    expect(interaction.getState().focus).toEqual(cell(ROW.desktopsWestUnits, 't:q2'));
  });

  it('toggles the focused member with Enter, keeping the focus on its row', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(tree(ROW.laptops));
    expect(controller.runGridCommand('toggleMember')).toBe(true);
    const row = controller.getViewModel().rows.find((candidate) => candidate.key === ROW.laptops);
    expect(row).toMatchObject({ expanded: true });
    expect(interaction.getState().focus).toEqual(tree(ROW.laptops));
    controller.runGridCommand('toggleMember');
    expect(controller.getViewModel().rows[1]).toMatchObject({ expanded: false });
    // A leaf has nothing to toggle; the key is still the grid's.
    interaction.getState().focusCell(tree(ROW.laptopsEastUnits));
    expect(controller.runGridCommand('toggleMember')).toBe(true);
  });

  it('expands with → and collapses with ← in the tree column before moving', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(tree(ROW.laptops));
    controller.runGridCommand('right');
    expect(controller.getViewModel().rows[1]).toMatchObject({ expanded: true });
    expect(interaction.getState().focus).toEqual(tree(ROW.laptops));
    controller.runGridCommand('right');
    expect(interaction.getState().focus).toEqual(tree('product:a'));
    controller.runGridCommand('left');
    expect(interaction.getState().focus).toEqual(tree(ROW.laptops));
    controller.runGridCommand('left');
    expect(controller.getViewModel().rows[1]).toMatchObject({ expanded: false });
    controller.runGridCommand('left');
    expect(interaction.getState().focus).toEqual(tree(ROW.all));
  });

  it('expands and collapses the innermost member with Alt+↓ and Alt+↑, following the row', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.laptopsEastUnits, 't:q2'));
    expect(controller.runGridCommand('expandMember')).toBe(true);
    expect(interaction.getState().focus).toEqual(cell('product:laptops/location:x#units', 't:q2'));
    expect(controller.runGridCommand('collapseMember')).toBe(true);
    expect(interaction.getState().focus).toEqual(cell(ROW.laptopsEastUnits, 't:q2'));
    // Collapsing again folds the dimension's root, the nearest expanded member above.
    controller.runGridCommand('collapseMember');
    expect(interaction.getState().focus).toEqual(
      cell('product:laptops/location:all#units', 't:q2'),
    );
    // Above the location root, the nearest expanded member is the product root; the focus goes
    // to the first row of the same measure under it.
    controller.runGridCommand('collapseMember');
    expect(interaction.getState().focus).toEqual(cell('product:all/location:east#units', 't:q2'));
    controller.runGridCommand('collapseMember');
    controller.runGridCommand('collapseMember');
    expect(interaction.getState().focus).toEqual(cell('product:all/location:all#units', 't:q2'));
    // Both roots are collapsed; nothing is left to collapse.
    const before = controller.getViewModel();
    expect(controller.runGridCommand('collapseMember')).toBe(true);
    expect(controller.getViewModel()).toBe(before);
  });

  it('leaves a leaf member alone on Alt+↓', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.laptopsEastUnits, 't:q1'));
    controller.runGridCommand('expandMember');
    const before = controller.getViewModel();
    controller.runGridCommand('expandMember');
    expect(controller.getViewModel()).toBe(before);
    expect(interaction.getState().focus).toEqual(cell('product:laptops/location:x#units', 't:q1'));
  });

  it('expands and collapses the focused period with Alt+→ and Alt+←, following the column', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.laptopsEastUnits, 't:q2'));
    expect(controller.runGridCommand('expandPeriod')).toBe(true);
    expect(controller.getViewModel().columns.map((column) => column.key)).toEqual([
      't:q1',
      't:w3',
      't:w4',
    ]);
    expect(interaction.getState().focus).toEqual(cell(ROW.laptopsEastUnits, 't:w3'));
    // A week has no children to expand.
    controller.runGridCommand('right');
    controller.runGridCommand('expandPeriod');
    expect(interaction.getState().focus).toEqual(cell(ROW.laptopsEastUnits, 't:w4'));
    expect(controller.runGridCommand('collapsePeriod')).toBe(true);
    expect(interaction.getState().focus).toEqual(cell(ROW.laptopsEastUnits, 't:q2'));
    controller.runGridCommand('collapsePeriod');
    expect(controller.getViewModel().columns.map((column) => column.key)).toEqual(['t:y25']);
    expect(interaction.getState().focus).toEqual(cell(ROW.laptopsEastUnits, 't:y25'));
    // The year is the first visible level: it cannot be collapsed.
    expect(controller.runGridCommand('collapsePeriod')).toBe(true);
    expect(controller.getViewModel().columns.map((column) => column.key)).toEqual(['t:y25']);
  });

  it('collapses a total column into its own period', () => {
    const { controller, interaction } = setup();
    controller.setShowTotals(true);
    const keys = controller.getViewModel().columns.map((column) => column.key);
    const total = keys.find((columnKey) => columnKey.startsWith('ts:')) as string;
    expect(total).toBe('ts:y25');
    interaction.getState().focusCell(cell(ROW.laptopsEastUnits, total));
    controller.runGridCommand('collapsePeriod');
    expect(controller.getViewModel().columns.map((column) => column.key)).toEqual(['t:y25']);
    expect(interaction.getState().focus).toEqual(cell(ROW.laptopsEastUnits, 't:y25'));
  });

  it('ignores the Alt commands outside value cells', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(tree(ROW.laptopsEastUnits));
    const before = controller.getViewModel();
    for (const command of [
      'expandPeriod',
      'collapsePeriod',
      'expandMember',
      'collapseMember',
    ] as const) {
      expect(controller.runGridCommand(command)).toBe(true);
    }
    expect(controller.getViewModel()).toBe(before);
  });

  it('focuses the tree cell of a search match it goes to with focus', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.laptopsEastUnits, 't:q1'));
    const match = controller.search('Site X').matches[0];
    expect(match).toBeDefined();
    controller.goToMatch(match ?? [], { focus: true });
    const revealed = interaction.getState().revealed;
    expect(interaction.getState().focus).toEqual(tree(revealed?.rowKey ?? ''));
    expect(interaction.getState().selection).toBeUndefined();
  });
});

describe('GridNavigator relocation', () => {
  const navigator = new GridNavigator(
    new Map([
      ['product', PRODUCT],
      ['location', LOCATION],
    ]),
  );

  it('falls back to the nearest row and column when nothing related is left', () => {
    const { controller } = setup();
    const model = controller.getViewModel();
    const gone = {
      ...model.rows[4],
      key: 'gone',
      measureId: 'other',
    } as (typeof model.rows)[number];
    expect(navigator.relocateRow(model.rows, gone, 99)).toBe(model.rows.length - 1);
    expect(navigator.relocateRow([], gone, 0)).toBe(-1);
    const column = {
      ...model.columns[0],
      key: 't:gone',
      memberIndex: 99,
      chain: [99],
    } as (typeof model.columns)[number];
    expect(navigator.relocateColumn(model.columns, column, 1)).toBe(1);
    expect(navigator.relocateColumn([], column, 0)).toBe(-1);
  });
});
