import type { ProjectedRowOfPath, TimeColumn } from '@demandpro/hierarchy';
import { TREE_COLUMN_KEY, type CellAddress, type CellSelection } from './interaction_store';

/** A rectangle of the grid as indexes into the view model's rows and columns, both inclusive. */
export interface CellRange {
  readonly rowFrom: number;
  readonly rowTo: number;
  readonly columnFrom: number;
  readonly columnTo: number;
}

/** What the grid needs of the view to place a range. */
export interface RangeModel {
  readonly rows: readonly ProjectedRowOfPath[];
  readonly columns: readonly TimeColumn[];
}

/**
 * The rectangle a selection covers, or undefined when an end is not in the view (a row that was
 * collapsed, a column that was removed) or is the tree column. A single cell is a range of one.
 */
export function rangeOf(
  model: RangeModel,
  selection: CellSelection | undefined,
): CellRange | undefined {
  if (
    selection === undefined ||
    selection.anchor.columnKey === TREE_COLUMN_KEY ||
    selection.focus.columnKey === TREE_COLUMN_KEY
  ) {
    return undefined;
  }
  const rows = [selection.anchor.rowKey, selection.focus.rowKey].map((key) =>
    model.rows.findIndex((row) => row.key === key),
  );
  const columns = [selection.anchor.columnKey, selection.focus.columnKey].map((key) =>
    model.columns.findIndex((column) => column.key === key),
  );
  if (rows.includes(-1) || columns.includes(-1)) {
    return undefined;
  }
  return {
    rowFrom: Math.min(...rows),
    rowTo: Math.max(...rows),
    columnFrom: Math.min(...columns),
    columnTo: Math.max(...columns),
  };
}

/** Whether a range holds more than one cell. */
export function isMultiCell(model: RangeModel, range: CellRange | undefined): boolean {
  if (range === undefined) {
    return false;
  }
  let measureRows = 0;
  for (let at = range.rowFrom; at <= range.rowTo; at += 1) {
    if (model.rows[at]?.kind === 'measure') {
      measureRows += 1;
    }
  }
  return measureRows * (range.columnTo - range.columnFrom + 1) > 1;
}

/**
 * The cells of a range as rows of addresses, top to bottom and left to right. Group rows hold
 * no values and are left out, so a range over expanded rows is the measure rows in it.
 */
export function rangeAddresses(model: RangeModel, range: CellRange): CellAddress[][] {
  const rows: CellAddress[][] = [];
  for (let at = range.rowFrom; at <= range.rowTo; at += 1) {
    const row = model.rows[at];
    if (row?.kind !== 'measure') {
      continue;
    }
    const cells: CellAddress[] = [];
    for (let column = range.columnFrom; column <= range.columnTo; column += 1) {
      const key = model.columns[column]?.key;
      if (key !== undefined) {
        cells.push({ rowKey: row.key, columnKey: key });
      }
    }
    rows.push(cells);
  }
  return rows;
}

/**
 * The cells a paste of `height` × `width` values reaches from an anchor: the measure rows from
 * the anchor's row down and the columns from its column right, as far as the grid goes. Rows
 * and columns past the edge are not in the result, so those values are skipped.
 */
export function pasteTargets(
  model: RangeModel,
  anchor: CellAddress,
  height: number,
  width: number,
): (CellAddress | undefined)[][] {
  const anchorRow = model.rows.findIndex((row) => row.key === anchor.rowKey);
  const anchorColumn = model.columns.findIndex((column) => column.key === anchor.columnKey);
  if (anchorRow === -1 || anchorColumn === -1) {
    return [];
  }
  const measureRows = model.rows.slice(anchorRow).filter((row) => row.kind === 'measure');
  const targets: (CellAddress | undefined)[][] = [];
  for (let y = 0; y < height; y += 1) {
    const row = measureRows[y];
    const cells: (CellAddress | undefined)[] = [];
    for (let x = 0; x < width; x += 1) {
      const column = model.columns[anchorColumn + x];
      cells.push(
        row === undefined || column === undefined
          ? undefined
          : { rowKey: row.key, columnKey: column.key },
      );
    }
    targets.push(cells);
  }
  return targets;
}
