import {
  pathKey,
  type DimensionIndex,
  type NodePath,
  type PathNode,
  type ProjectedRow,
  type TimeColumn,
} from '@demandpro/hierarchy';
import { TREE_COLUMN_KEY, type CellAddress } from './interaction_store';

export { TREE_COLUMN_KEY };

/** Where keyboard focus is in the grid: the tree column or a value cell. */
export type GridArea = 'tree' | 'cell';

/** What a key does in the grid (tech spec §10.7). */
export type GridCommand =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  /** Tab: the next value cell, wrapping to the next row. */
  | 'next'
  /** Shift+Tab: the previous value cell, wrapping to the previous row. */
  | 'previous'
  | 'rowStart'
  | 'rowEnd'
  | 'gridStart'
  | 'gridEnd'
  | 'pageUp'
  | 'pageDown'
  /** Enter or Space on a member: expand or collapse it. */
  | 'toggleMember'
  | 'expandPeriod'
  | 'collapsePeriod'
  | 'expandMember'
  | 'collapseMember'
  /** Shift with an arrow: grows or shrinks the selection from its anchor (tech spec §10.4). */
  | 'extendUp'
  | 'extendDown'
  | 'extendLeft'
  | 'extendRight';

/** The parts of a keyboard event that pick a command. */
export interface KeyInput {
  readonly key: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}

/**
 * The command a key stands for where the focus is, or undefined when the grid leaves the key to
 * the browser or to another handler (the editor keys, Ctrl/Cmd+F, Ctrl/Cmd+C).
 */
export function commandForKey(input: KeyInput, area: GridArea): GridCommand | undefined {
  const { key, altKey, shiftKey } = input;
  const command = input.ctrlKey || input.metaKey;
  if (altKey) {
    if (command || shiftKey || area !== 'cell') {
      return undefined;
    }
    switch (key) {
      case 'ArrowRight':
        return 'expandPeriod';
      case 'ArrowLeft':
        return 'collapsePeriod';
      case 'ArrowDown':
        return 'expandMember';
      case 'ArrowUp':
        return 'collapseMember';
      default:
        return undefined;
    }
  }
  if (command) {
    if (shiftKey) {
      return undefined;
    }
    if (key === 'Home') return 'gridStart';
    if (key === 'End') return 'gridEnd';
    return undefined;
  }
  if (key === 'Tab') {
    return area === 'cell' ? (shiftKey ? 'previous' : 'next') : undefined;
  }
  if (shiftKey) {
    if (area !== 'cell') {
      return undefined;
    }
    switch (key) {
      case 'ArrowUp':
        return 'extendUp';
      case 'ArrowDown':
        return 'extendDown';
      case 'ArrowLeft':
        return 'extendLeft';
      case 'ArrowRight':
        return 'extendRight';
      default:
        return undefined;
    }
  }
  switch (key) {
    case 'ArrowUp':
      return 'up';
    case 'ArrowDown':
      return 'down';
    case 'ArrowLeft':
      return 'left';
    case 'ArrowRight':
      return 'right';
    case 'Home':
      return 'rowStart';
    case 'End':
      return 'rowEnd';
    case 'PageUp':
      return 'pageUp';
    case 'PageDown':
      return 'pageDown';
    case 'Enter':
    case ' ':
      return area === 'tree' ? 'toggleMember' : undefined;
    default:
      return undefined;
  }
}

/** One line of the keyboard help: the keys (each alternative a list of keys) and what they do. */
export interface KeyboardHelpEntry {
  readonly keys: readonly (readonly string[])[];
  readonly action: string;
}

export interface KeyboardHelpSection {
  readonly title: string;
  readonly entries: readonly KeyboardHelpEntry[];
}

/** The keyboard map shown in the app (tech spec §10.7). Only keys that work are listed. */
export const KEYBOARD_MAP: readonly KeyboardHelpSection[] = [
  {
    title: 'Value cell',
    entries: [
      { keys: [['↑'], ['↓'], ['←'], ['→']], action: 'Move between cells' },
      { keys: [['Tab'], ['Shift', 'Tab']], action: 'Next or previous cell' },
      {
        keys: [
          ['Shift', '↑'],
          ['Shift', '↓'],
          ['Shift', '←'],
          ['Shift', '→'],
        ],
        action: 'Extend the selection',
      },
      { keys: [['Ctrl/Cmd', 'C']], action: 'Copy the selection as tab-separated text' },
      { keys: [['Ctrl/Cmd', 'V']], action: 'Paste at the focused cell' },
      { keys: [['Home'], ['End']], action: 'First or last cell of the row' },
      {
        keys: [
          ['Ctrl/Cmd', 'Home'],
          ['Ctrl/Cmd', 'End'],
        ],
        action: 'First or last cell',
      },
      { keys: [['Page Up'], ['Page Down']], action: 'Move by one screen' },
      { keys: [['Enter'], ['F2'], ['0–9']], action: 'Edit, if editable' },
      { keys: [['Esc']], action: 'Cancel the edit' },
      {
        keys: [
          ['Alt', '→'],
          ['Alt', '←'],
        ],
        action: 'Expand or collapse the period',
      },
      {
        keys: [
          ['Alt', '↓'],
          ['Alt', '↑'],
        ],
        action: 'Expand or collapse the innermost member',
      },
    ],
  },
  {
    title: 'Tree column',
    entries: [
      { keys: [['↑'], ['↓']], action: 'Previous or next row' },
      { keys: [['→']], action: 'Expand, or move to the first child' },
      { keys: [['←']], action: 'Collapse, or move to the parent' },
      { keys: [['Enter'], ['Space']], action: 'Expand or collapse' },
    ],
  },
  {
    title: 'Anywhere',
    entries: [{ keys: [['Ctrl/Cmd', 'F']], action: 'Search members' }],
  },
];

/** Grid positions by key, built once per rows or columns array. */
const ROW_INDEXES = new WeakMap<readonly ProjectedRow[], Map<string, number>>();
const COLUMN_INDEXES = new WeakMap<readonly TimeColumn[], Map<string, number>>();

function indexOfKey<T extends { readonly key: string }>(
  cache: WeakMap<readonly T[], Map<string, number>>,
  items: readonly T[],
  key: string,
): number {
  let byKey = cache.get(items);
  if (byKey === undefined) {
    byKey = new Map(items.map((item, i) => [item.key, i]));
    cache.set(items, byKey);
  }
  return byKey.get(key) ?? -1;
}

export function rowIndexOf(rows: readonly ProjectedRow[], key: string): number {
  return indexOfKey(ROW_INDEXES, rows, key);
}

export function columnIndexOf(columns: readonly TimeColumn[], key: string): number {
  return indexOfKey(COLUMN_INDEXES, columns, key);
}

/** The rows and columns the keyboard moves over. */
export interface GridShape {
  readonly rows: readonly ProjectedRow[];
  readonly columns: readonly TimeColumn[];
}

/**
 * Keyboard movement over the projected rows and columns (tech spec §10.7). It is framework-free:
 * it turns a focus address and a command into the next address, finds a row's parent in the
 * tree, and finds where focus belongs after the rows or columns changed under it.
 */
export class GridNavigator {
  constructor(private readonly dimensions: ReadonlyMap<string, DimensionIndex>) {}

  /**
   * Where a movement command takes the focus, or undefined when it leaves the grid (Tab past the
   * last cell). Commands that are not movements, and an address that is not in the grid, keep
   * the focus where it is.
   */
  move(
    shape: GridShape,
    from: CellAddress,
    command: GridCommand,
    pageSize: number,
  ): CellAddress | undefined {
    const rowIndex = rowIndexOf(shape.rows, from.rowKey);
    if (rowIndex < 0) {
      return from;
    }
    if (from.columnKey === TREE_COLUMN_KEY) {
      return this.moveInTree(shape, rowIndex, command, pageSize) ?? from;
    }
    const columnIndex = columnIndexOf(shape.columns, from.columnKey);
    if (columnIndex < 0) {
      return from;
    }
    return this.moveInCells(shape, rowIndex, columnIndex, command, pageSize);
  }

  /** The index of the row a row sits under in the tree, or -1 for a top-level row. */
  parentRow(rows: readonly ProjectedRow[], index: number): number {
    const row = rows[index];
    if (row === undefined) {
      return -1;
    }
    if (row.kind === 'measure') {
      return this.firstVisible(rows, row.path);
    }
    return this.firstVisible(rows, this.parentPath(row.path));
  }

  /**
   * The member row a measure row belongs to, and that row's ancestors, nearest first: the rows
   * that collapsing could hide the measure row under.
   */
  ancestorRows(rows: readonly ProjectedRow[], index: number): number[] {
    const ancestors: number[] = [];
    for (let at = this.parentRow(rows, index); at >= 0; at = this.parentRow(rows, at)) {
      ancestors.push(at);
    }
    return ancestors;
  }

  /**
   * Where focus that was on `previous` belongs in `rows`: the same row when it is still there,
   * else the first row of the same kind and measure whose members are the old ones, their
   * ancestors or their descendants (the row an expand or a collapse turned it into), else the
   * nearest row to where it was.
   */
  relocateRow(
    rows: readonly ProjectedRow[],
    previous: ProjectedRow,
    previousIndex: number,
  ): number {
    if (rows.length === 0) {
      return -1;
    }
    const kept = rowIndexOf(rows, previous.key);
    if (kept >= 0) {
      return kept;
    }
    let best = -1;
    let bestScore = -1;
    rows.forEach((row, i) => {
      if (
        row.kind !== previous.kind ||
        row.path.length !== previous.path.length ||
        (row.kind === 'measure' &&
          previous.kind === 'measure' &&
          row.measureId !== previous.measureId)
      ) {
        return;
      }
      let score = 0;
      for (let p = 0; p < row.path.length; p++) {
        const a = row.path[p] as PathNode;
        const b = previous.path[p] as PathNode;
        if (a.dimensionId !== b.dimensionId) return;
        if (a.memberId === b.memberId) {
          score++;
        } else if (!this.related(a, b)) {
          return;
        }
      }
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    });
    return best >= 0 ? best : Math.min(previousIndex, rows.length - 1);
  }

  /**
   * Where focus that was on `previous` belongs in `columns`: the same column, else the first
   * column under the old period (after it was expanded), else the column of a period above it
   * (after one was collapsed), else the nearest column to where it was.
   */
  relocateColumn(
    columns: readonly TimeColumn[],
    previous: TimeColumn,
    previousIndex: number,
  ): number {
    if (columns.length === 0) {
      return -1;
    }
    const kept = columnIndexOf(columns, previous.key);
    if (kept >= 0) {
      return kept;
    }
    const below = columns.findIndex((column) => column.chain.includes(previous.memberIndex));
    if (below >= 0) {
      return below;
    }
    const above = columns.findIndex(
      (column) => column.kind === 'period' && previous.chain.includes(column.memberIndex),
    );
    return above >= 0 ? above : Math.min(previousIndex, columns.length - 1);
  }

  private moveInTree(
    shape: GridShape,
    rowIndex: number,
    command: GridCommand,
    pageSize: number,
  ): CellAddress | undefined {
    const { rows, columns } = shape;
    const row = rows[rowIndex] as ProjectedRow;
    const tree = (index: number): CellAddress | undefined => {
      const target = rows[index];
      return target === undefined ? undefined : { rowKey: target.key, columnKey: TREE_COLUMN_KEY };
    };
    const firstColumn = columns[0];
    const lastColumn = columns[columns.length - 1];
    switch (command) {
      case 'up':
        return tree(Math.max(0, rowIndex - 1));
      case 'down':
        return tree(Math.min(rows.length - 1, rowIndex + 1));
      case 'pageUp':
        return tree(Math.max(0, rowIndex - pageSize));
      case 'pageDown':
        return tree(Math.min(rows.length - 1, rowIndex + pageSize));
      case 'gridStart':
        return tree(0);
      case 'gridEnd':
        return tree(rows.length - 1);
      case 'right':
        if (row.kind === 'measure') {
          return firstColumn === undefined
            ? undefined
            : { rowKey: row.key, columnKey: firstColumn.key };
        }
        return this.parentRow(rows, rowIndex + 1) === rowIndex ? tree(rowIndex + 1) : undefined;
      case 'left': {
        const parent = this.parentRow(rows, rowIndex);
        return parent < 0 ? undefined : tree(parent);
      }
      case 'rowEnd':
        return row.kind === 'measure' && lastColumn !== undefined
          ? { rowKey: row.key, columnKey: lastColumn.key }
          : undefined;
      default:
        return undefined;
    }
  }

  private moveInCells(
    shape: GridShape,
    rowIndex: number,
    columnIndex: number,
    command: GridCommand,
    pageSize: number,
  ): CellAddress | undefined {
    const { rows, columns } = shape;
    const row = rows[rowIndex] as ProjectedRow;
    const last = columns.length - 1;
    const at = (index: number, column: number): CellAddress => ({
      rowKey: (rows[index] as ProjectedRow).key,
      columnKey: (columns[column] as TimeColumn).key,
    });
    const here = at(rowIndex, columnIndex);
    switch (command) {
      case 'up': {
        const target = this.measureRow(rows, rowIndex - 1, -1);
        return target < 0 ? here : at(target, columnIndex);
      }
      case 'down': {
        const target = this.measureRow(rows, rowIndex + 1, 1);
        return target < 0 ? here : at(target, columnIndex);
      }
      case 'pageUp': {
        const start = Math.max(0, rowIndex - pageSize);
        const target = this.nearestMeasureRow(rows, start, -1);
        return target < 0 ? here : at(target, columnIndex);
      }
      case 'pageDown': {
        const start = Math.min(rows.length - 1, rowIndex + pageSize);
        const target = this.nearestMeasureRow(rows, start, 1);
        return target < 0 ? here : at(target, columnIndex);
      }
      case 'left':
        return columnIndex > 0
          ? at(rowIndex, columnIndex - 1)
          : { rowKey: row.key, columnKey: TREE_COLUMN_KEY };
      case 'right':
        return at(rowIndex, Math.min(last, columnIndex + 1));
      case 'rowStart':
        return at(rowIndex, 0);
      case 'rowEnd':
        return at(rowIndex, last);
      case 'gridStart': {
        const target = this.measureRow(rows, 0, 1);
        return target < 0 ? here : at(target, 0);
      }
      case 'gridEnd': {
        const target = this.measureRow(rows, rows.length - 1, -1);
        return target < 0 ? here : at(target, last);
      }
      case 'next': {
        if (columnIndex < last) return at(rowIndex, columnIndex + 1);
        const target = this.measureRow(rows, rowIndex + 1, 1);
        return target < 0 ? undefined : at(target, 0);
      }
      case 'previous': {
        if (columnIndex > 0) return at(rowIndex, columnIndex - 1);
        const target = this.measureRow(rows, rowIndex - 1, -1);
        return target < 0 ? undefined : at(target, last);
      }
      default:
        return here;
    }
  }

  /** The first measure row from `start` in direction `step`, or -1. Member rows have no cells. */
  private measureRow(rows: readonly ProjectedRow[], start: number, step: 1 | -1): number {
    for (let i = start; i >= 0 && i < rows.length; i += step) {
      if ((rows[i] as ProjectedRow).kind === 'measure') return i;
    }
    return -1;
  }

  /** The measure row nearest `start`, looking in direction `step` first. */
  private nearestMeasureRow(rows: readonly ProjectedRow[], start: number, step: 1 | -1): number {
    const ahead = this.measureRow(rows, start, step);
    return ahead >= 0 ? ahead : this.measureRow(rows, start, step === 1 ? -1 : 1);
  }

  /**
   * The path of the member a member row sits under: its parent in its own dimension, or for the
   * root of an inner dimension the outer member it is nested in. Empty for a top-level root.
   */
  private parentPath(path: NodePath): NodePath {
    const node = path[path.length - 1];
    if (node === undefined) {
      return [];
    }
    const outer = path.slice(0, -1);
    const index = this.dimensions.get(node.dimensionId);
    const member = index?.idToIndex.get(node.memberId);
    if (index === undefined || member === undefined) {
      return outer;
    }
    const parent = index.parent[member] as number;
    if (parent < 0) {
      return outer;
    }
    return [
      ...outer,
      {
        dimensionId: node.dimensionId,
        memberId: index.ids[parent] as string,
        depth: index.depth[parent] as number,
      },
    ];
  }

  /** The row of `path`, or of the nearest ancestor that has a row (a filter can hide some). */
  private firstVisible(rows: readonly ProjectedRow[], path: NodePath): number {
    for (let at = path; at.length > 0; at = this.parentPath(at)) {
      const index = rowIndexOf(rows, pathKey(at));
      if (index >= 0) return index;
    }
    return -1;
  }

  /** Two members of one dimension where one is an ancestor of the other. */
  private related(a: PathNode, b: PathNode): boolean {
    const index = this.dimensions.get(a.dimensionId);
    const first = index?.idToIndex.get(a.memberId);
    const second = index?.idToIndex.get(b.memberId);
    if (index === undefined || first === undefined || second === undefined) {
      return false;
    }
    const isAncestor = (ancestor: number, member: number): boolean => {
      for (let at = index.parent[member] as number; at >= 0; at = index.parent[at] as number) {
        if (at === ancestor) return true;
      }
      return false;
    };
    return isAncestor(first, second) || isAncestor(second, first);
  }
}
