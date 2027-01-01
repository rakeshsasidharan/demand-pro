import { describe, expect, it } from 'vitest';
import { attributeSetup } from './attribute_test_support';
import { TREE_COLUMN_KEY, type CellAddress } from './interaction_store';
import {
  GridNavigator,
  KEYBOARD_MAP,
  commandForKey,
  type GridCommand,
  type KeyInput,
} from './keyboard_navigation';

const key = (value: string, modifiers: Partial<Omit<KeyInput, 'key'>> = {}): KeyInput => ({
  key: value,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...modifiers,
});

const TURIN = [{ attributeId: 'family', valueId: 'turin' }];

// The fixture's view with Turin expanded, by row index:
//  0 All (expanded)                  6 turin/beta#units
//  1 turin (expanded)                7 turin/beta#capacity
//  2 turin/altos (collapsed)         8 genoa (collapsed)
//  3 turin/altos#units               9 genoa#units
//  4 turin/altos#capacity           10 genoa#capacity
//  5 turin/beta (collapsed)
// Columns: t:q1, t:q2.
const ROW = {
  all: '',
  turin: 'family:turin',
  altos: 'family:turin/vendor:altos',
  altosUnits: 'family:turin/vendor:altos#units',
  altosCapacity: 'family:turin/vendor:altos#capacity',
  beta: 'family:turin/vendor:beta',
  betaUnits: 'family:turin/vendor:beta#units',
  genoa: 'family:genoa',
  genoaUnits: 'family:genoa#units',
  genoaCapacity: 'family:genoa#capacity',
} as const;

const tree = (rowKey: string): CellAddress => ({ rowKey, columnKey: TREE_COLUMN_KEY });
const cell = (rowKey: string, columnKey: string): CellAddress => ({ rowKey, columnKey });

function setup() {
  const world = attributeSetup();
  world.controller.toggleRow(TURIN);
  return world;
}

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

  it('toggles a group row with Enter or Space in the tree column only', () => {
    expect(commandForKey(key('Enter'), 'tree')).toBe('toggleRow');
    expect(commandForKey(key(' '), 'tree')).toBe('toggleRow');
    // In a value cell, Enter opens the editor; the grid handles that before commands.
    expect(commandForKey(key('Enter'), 'cell')).toBeUndefined();
    expect(commandForKey(key(' '), 'cell')).toBeUndefined();
  });

  it('expands and collapses periods and rows with Alt and an arrow in a value cell', () => {
    expect(commandForKey(key('ArrowRight', { altKey: true }), 'cell')).toBe('expandPeriod');
    expect(commandForKey(key('ArrowLeft', { altKey: true }), 'cell')).toBe('collapsePeriod');
    expect(commandForKey(key('ArrowDown', { altKey: true }), 'cell')).toBe('expandRow');
    expect(commandForKey(key('ArrowUp', { altKey: true }), 'cell')).toBe('collapseRow');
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
    expect(actions).toContain('Expand the row, or collapse the nearest expanded row above');
    expect(actions).toContain('Search the rows');
    expect(actions).toContain('Collapse, or move to the parent');
    expect(KEYBOARD_MAP.map((section) => section.title)).toEqual([
      'Value cell',
      'Tree column',
      'Anywhere',
    ]);
  });
});

describe('GridNavigator.move', () => {
  const navigator = new GridNavigator();
  const model = setup().controller.getViewModel();
  const move = (from: CellAddress, command: GridCommand, pageSize = 5) =>
    navigator.move(model, from, command, pageSize);

  it('has the rows the comments above describe', () => {
    expect(model.rows.map((row) => row.key)).toEqual([
      ROW.all,
      ROW.turin,
      ROW.altos,
      ROW.altosUnits,
      ROW.altosCapacity,
      ROW.beta,
      ROW.betaUnits,
      'family:turin/vendor:beta#capacity',
      ROW.genoa,
      ROW.genoaUnits,
      ROW.genoaCapacity,
    ]);
    expect(model.columns.map((column) => column.key)).toEqual(['t:q1', 't:q2']);
  });

  it('moves up and down every row in the tree column, stopping at the ends', () => {
    expect(move(tree(ROW.all), 'down')).toEqual(tree(ROW.turin));
    expect(move(tree(ROW.turin), 'up')).toEqual(tree(ROW.all));
    expect(move(tree(ROW.all), 'up')).toEqual(tree(ROW.all));
    expect(move(tree(ROW.genoaCapacity), 'down')).toEqual(tree(ROW.genoaCapacity));
    expect(move(tree(ROW.all), 'gridEnd')).toEqual(tree(ROW.genoaCapacity));
    expect(move(tree(ROW.genoaCapacity), 'gridStart')).toEqual(tree(ROW.all));
    expect(move(tree(ROW.all), 'pageDown')).toEqual(tree(ROW.beta));
    expect(move(tree(ROW.turin), 'pageUp')).toEqual(tree(ROW.all));
  });

  it('moves right to the first child row and left to the group row above in the tree column', () => {
    expect(move(tree(ROW.all), 'right')).toEqual(tree(ROW.turin));
    expect(move(tree(ROW.turin), 'right')).toEqual(tree(ROW.altos));
    // A collapsed row's first child is its first measure row.
    expect(move(tree(ROW.altos), 'right')).toEqual(tree(ROW.altosUnits));
    expect(move(tree(ROW.altos), 'left')).toEqual(tree(ROW.turin));
    expect(move(tree(ROW.beta), 'left')).toEqual(tree(ROW.turin));
    expect(move(tree(ROW.turin), 'left')).toEqual(tree(ROW.all));
    // The All row has no parent.
    expect(move(tree(ROW.all), 'left')).toEqual(tree(ROW.all));
  });

  it('moves from a measure row label to its group row or into its first and last cells', () => {
    expect(move(tree(ROW.altosCapacity), 'left')).toEqual(tree(ROW.altos));
    expect(move(tree(ROW.genoaUnits), 'left')).toEqual(tree(ROW.genoa));
    expect(move(tree(ROW.altosUnits), 'right')).toEqual(cell(ROW.altosUnits, 't:q1'));
    expect(move(tree(ROW.altosUnits), 'rowEnd')).toEqual(cell(ROW.altosUnits, 't:q2'));
    expect(move(tree(ROW.altos), 'rowEnd')).toEqual(tree(ROW.altos));
  });

  it('moves between value cells, skipping group rows, and into the tree column', () => {
    const from = cell(ROW.altosUnits, 't:q1');
    expect(move(from, 'down')).toEqual(cell(ROW.altosCapacity, 't:q1'));
    expect(move(cell(ROW.altosCapacity, 't:q1'), 'down')).toEqual(cell(ROW.betaUnits, 't:q1'));
    expect(move(from, 'up')).toEqual(from);
    expect(move(from, 'right')).toEqual(cell(ROW.altosUnits, 't:q2'));
    expect(move(cell(ROW.altosUnits, 't:q2'), 'right')).toEqual(cell(ROW.altosUnits, 't:q2'));
    expect(move(from, 'left')).toEqual(tree(ROW.altosUnits));
    expect(move(from, 'rowEnd')).toEqual(cell(ROW.altosUnits, 't:q2'));
    expect(move(cell(ROW.altosUnits, 't:q2'), 'rowStart')).toEqual(from);
    expect(move(cell(ROW.genoaCapacity, 't:q1'), 'gridStart')).toEqual(from);
    expect(move(from, 'gridEnd')).toEqual(cell(ROW.genoaCapacity, 't:q2'));
  });

  it('pages by the given number of rows to the nearest measure row', () => {
    const from = cell(ROW.altosUnits, 't:q2');
    expect(move(from, 'pageDown', 5)).toEqual(cell(ROW.genoaUnits, 't:q2'));
    expect(move(from, 'pageDown', 100)).toEqual(cell(ROW.genoaCapacity, 't:q2'));
    expect(move(cell(ROW.genoaCapacity, 't:q2'), 'pageUp', 100)).toEqual(from);
  });

  it('wraps Tab and Shift+Tab across rows and leaves the grid past either end', () => {
    expect(move(cell(ROW.altosUnits, 't:q1'), 'next')).toEqual(cell(ROW.altosUnits, 't:q2'));
    expect(move(cell(ROW.altosCapacity, 't:q2'), 'next')).toEqual(cell(ROW.betaUnits, 't:q1'));
    expect(move(cell(ROW.betaUnits, 't:q1'), 'previous')).toEqual(cell(ROW.altosCapacity, 't:q2'));
    expect(move(cell(ROW.genoaCapacity, 't:q2'), 'next')).toBeUndefined();
    expect(move(cell(ROW.altosUnits, 't:q1'), 'previous')).toBeUndefined();
  });

  it('keeps a focus that is not in the grid', () => {
    expect(move(tree('gone'), 'down')).toEqual(tree('gone'));
    expect(move(cell(ROW.altosUnits, 't:gone'), 'down')).toEqual(cell(ROW.altosUnits, 't:gone'));
  });
});

describe('GridNavigator rows above', () => {
  const navigator = new GridNavigator();

  it('finds a row’s group row, or the nearest one shown when a filter hides it', () => {
    const { controller } = setup();
    const rows = controller.getViewModel().rows;
    const index = (rowKey: string) => rows.findIndex((row) => row.key === rowKey);
    expect(navigator.parentRow(rows, index(ROW.altosUnits))).toBe(index(ROW.altos));
    expect(navigator.parentRow(rows, index(ROW.altos))).toBe(index(ROW.turin));
    expect(navigator.parentRow(rows, index(ROW.all))).toBe(-1);
    expect(navigator.parentRow(rows, 99)).toBe(-1);
    expect(navigator.ancestorRows(rows, index(ROW.altosUnits))).toEqual([
      index(ROW.altos),
      index(ROW.turin),
      index(ROW.all),
    ]);
    // Without the Turin row, Altos sits right under All.
    const filtered = rows.filter((row) => row.key !== ROW.turin);
    expect(
      navigator.parentRow(
        filtered,
        filtered.findIndex((row) => row.key === ROW.altos),
      ),
    ).toBe(0);
  });
});

describe('AttributeWorksheetController.runGridCommand', () => {
  it('does nothing without a focus, or with a focus on a row that is gone', () => {
    const { controller, interaction } = setup();
    expect(controller.runGridCommand('down')).toBe(false);
    interaction.getState().focusCell(tree('gone'));
    expect(controller.runGridCommand('down')).toBe(false);
  });

  it('moves the focus and selects value cells', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(tree(ROW.altosUnits));
    expect(controller.runGridCommand('right')).toBe(true);
    expect(interaction.getState().focus).toEqual(cell(ROW.altosUnits, 't:q1'));
    expect(interaction.getState().selection?.anchor).toEqual(cell(ROW.altosUnits, 't:q1'));
    expect(controller.runGridCommand('left')).toBe(true);
    expect(interaction.getState().focus).toEqual(tree(ROW.altosUnits));
    expect(interaction.getState().selection).toBeUndefined();
  });

  it('lets Tab leave the grid past the last cell', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.genoaCapacity, 't:q2'));
    expect(controller.runGridCommand('next')).toBe(false);
    expect(interaction.getState().focus).toEqual(cell(ROW.genoaCapacity, 't:q2'));
  });

  it('extends the selection from its anchor with Shift and an arrow, never into the tree', () => {
    const { controller, interaction } = setup();
    interaction.getState().selectCell(cell(ROW.altosUnits, 't:q1'));
    controller.runGridCommand('extendDown');
    controller.runGridCommand('extendRight');
    expect(interaction.getState().selection).toEqual({
      anchor: cell(ROW.altosUnits, 't:q1'),
      focus: cell(ROW.altosCapacity, 't:q2'),
    });
    controller.runGridCommand('extendLeft');
    controller.runGridCommand('extendLeft');
    expect(interaction.getState().selection?.focus).toEqual(cell(ROW.altosCapacity, 't:q1'));
  });

  it('toggles the focused group row with Enter, keeping the focus on it', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(tree(ROW.genoa));
    expect(controller.runGridCommand('toggleRow')).toBe(true);
    const genoa = () => controller.getViewModel().rows.find((row) => row.key === ROW.genoa);
    expect(genoa()).toMatchObject({ expanded: true });
    expect(interaction.getState().focus).toEqual(tree(ROW.genoa));
    controller.runGridCommand('toggleRow');
    expect(genoa()).toMatchObject({ expanded: false });
    // A measure row has nothing to toggle; the key is still the grid's.
    interaction.getState().focusCell(tree(ROW.genoaUnits));
    const before = controller.getViewModel();
    expect(controller.runGridCommand('toggleRow')).toBe(true);
    expect(controller.getViewModel()).toBe(before);
  });

  it('expands with → and collapses with ← in the tree column before moving', () => {
    const { controller, interaction } = setup();
    const genoa = () => controller.getViewModel().rows.find((row) => row.key === ROW.genoa);
    interaction.getState().focusCell(tree(ROW.genoa));
    controller.runGridCommand('right');
    expect(genoa()).toMatchObject({ expanded: true });
    expect(interaction.getState().focus).toEqual(tree(ROW.genoa));
    controller.runGridCommand('right');
    expect(interaction.getState().focus).toEqual(tree('family:genoa/vendor:altos'));
    controller.runGridCommand('left');
    expect(interaction.getState().focus).toEqual(tree(ROW.genoa));
    controller.runGridCommand('left');
    expect(genoa()).toMatchObject({ expanded: false });
    controller.runGridCommand('left');
    expect(interaction.getState().focus).toEqual(tree(ROW.all));
  });

  it('expands with Alt+↓ and collapses the nearest expanded row with Alt+↑, following the row', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.altosUnits, 't:q2'));
    expect(controller.runGridCommand('expandRow')).toBe(true);
    // Under Altos the measures move to its only server type, T-1S.
    expect(interaction.getState().focus).toEqual(
      cell('family:turin/vendor:altos/server.main:t1#units', 't:q2'),
    );
    expect(controller.runGridCommand('collapseRow')).toBe(true);
    expect(interaction.getState().focus).toEqual(cell(ROW.altosUnits, 't:q2'));
    // Altos is collapsed now, so Alt+↑ folds Turin, the nearest expanded row above.
    controller.runGridCommand('collapseRow');
    expect(interaction.getState().focus).toEqual(cell('family:turin#units', 't:q2'));
    // Then All: its measures show under it with no extra row.
    controller.runGridCommand('collapseRow');
    expect(interaction.getState().focus).toEqual(cell('#units', 't:q2'));
    expect(controller.getViewModel().rows.map((row) => row.key)).toEqual([
      '',
      '#units',
      '#capacity',
    ]);
    // Nothing is left to collapse.
    const before = controller.getViewModel();
    expect(controller.runGridCommand('collapseRow')).toBe(true);
    expect(controller.getViewModel()).toBe(before);
  });

  it('leaves a row of the innermost attribute alone on Alt+↓', () => {
    const { controller, interaction } = setup();
    controller.expandAllRows();
    const leaf = controller
      .getViewModel()
      .rows.find((row) => row.kind === 'measure' && row.path.length === 4);
    if (leaf === undefined) throw new Error('a measure row of the innermost attribute is expected');
    interaction.getState().focusCell(cell(leaf.key, 't:q1'));
    const before = controller.getViewModel();
    expect(controller.runGridCommand('expandRow')).toBe(true);
    expect(controller.getViewModel()).toBe(before);
    expect(interaction.getState().focus).toEqual(cell(leaf.key, 't:q1'));
  });

  it('expands and collapses the focused period with Alt+→ and Alt+←, following the column', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.altosUnits, 't:q2'));
    expect(controller.runGridCommand('expandPeriod')).toBe(true);
    expect(controller.getViewModel().columns.map((column) => column.key)).toEqual([
      't:q1',
      't:w3',
      't:w4',
    ]);
    expect(interaction.getState().focus).toEqual(cell(ROW.altosUnits, 't:w3'));
    // A week has no children to expand.
    controller.runGridCommand('right');
    controller.runGridCommand('expandPeriod');
    expect(interaction.getState().focus).toEqual(cell(ROW.altosUnits, 't:w4'));
    expect(controller.runGridCommand('collapsePeriod')).toBe(true);
    expect(interaction.getState().focus).toEqual(cell(ROW.altosUnits, 't:q2'));
    controller.runGridCommand('collapsePeriod');
    expect(controller.getViewModel().columns.map((column) => column.key)).toEqual(['t:y25']);
    expect(interaction.getState().focus).toEqual(cell(ROW.altosUnits, 't:y25'));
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
    interaction.getState().focusCell(cell(ROW.altosUnits, total));
    controller.runGridCommand('collapsePeriod');
    expect(controller.getViewModel().columns.map((column) => column.key)).toEqual(['t:y25']);
    expect(interaction.getState().focus).toEqual(cell(ROW.altosUnits, 't:y25'));
  });

  it('ignores the Alt commands outside value cells', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(tree(ROW.altosUnits));
    const before = controller.getViewModel();
    for (const command of ['expandPeriod', 'collapsePeriod', 'expandRow', 'collapseRow'] as const) {
      expect(controller.runGridCommand(command)).toBe(true);
    }
    expect(controller.getViewModel()).toBe(before);
  });

  it('focuses the tree cell of a search match it goes to with focus', () => {
    const { controller, interaction } = setup();
    interaction.getState().focusCell(cell(ROW.altosUnits, 't:q1'));
    const match = controller.search('EMEA').matches[0];
    expect(match).toBeDefined();
    controller.goToMatch(match ?? [], { focus: true });
    const revealed = interaction.getState().revealed;
    expect(interaction.getState().focus).toEqual(tree(revealed?.rowKey ?? ''));
    expect(interaction.getState().selection).toBeUndefined();
  });
});

describe('GridNavigator relocation', () => {
  const navigator = new GridNavigator();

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

  it('prefers the related row that shares the most steps', () => {
    const { controller } = setup();
    const before = controller.getViewModel();
    const altos = before.rows.find(
      (row) => row.key === ROW.altosUnits,
    ) as (typeof before.rows)[number];
    controller.toggleRow(TURIN);
    const after = controller.getViewModel();
    expect(after.rows[navigator.relocateRow(after.rows, altos, 3)]?.key).toBe('family:turin#units');
  });
});
