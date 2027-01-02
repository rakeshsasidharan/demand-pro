import type { HeaderBand, HeaderCell, NodePath, TimeColumn } from '@demandpro/hierarchy';
import { TIME_AXIS_ID } from '@demandpro/hierarchy';

/** Pixel sizes of the grid. They match the Tailwind scale used by the cell classes (h-7, w-24). */
export const ROW_HEIGHT = 28;
export const HEADER_HEIGHT = 28;
export const COLUMN_WIDTH = 96;
export const TREE_COLUMN_WIDTH = 320;
/** Indentation per row level in the tree column (UI spec §4.2). */
export const INDENT_PX = 16;
/** Space the chevron button takes in front of a row label (size-6 plus gap-1). */
export const CHEVRON_SLOT_PX = 28;

/** The inclusive column range a header cell covers. */
export interface ColumnRange {
  readonly first: number;
  readonly last: number;
}

/** The cells of a header band that intersect the visible column range. */
export function visibleHeaderCells(band: HeaderBand, range: ColumnRange): readonly HeaderCell[] {
  return band.cells.filter(
    (cell) => cell.colStart <= range.last && cell.colStart + cell.colSpan - 1 >= range.first,
  );
}

/**
 * The expansion-state path of the period a header cell stands for. A period cell has its
 * column's path. A group cell is an expanded period: its node is rebuilt from the first column
 * it covers, whose header chain runs from the first visible level down to the column itself.
 */
export function headerCellPath(cell: HeaderCell, columns: readonly TimeColumn[]): NodePath {
  const column = columns[cell.colStart];
  if (column === undefined) {
    throw new RangeError(`header cell ${cell.key} starts outside the columns`);
  }
  if (cell.kind !== 'group') {
    return column.path;
  }
  return [
    {
      dimensionId: TIME_AXIS_ID,
      memberId: cell.periodId,
      depth: column.depth - (column.chain.length - 1 - cell.band),
    },
  ];
}

/** The accessible name of a time header cell, for example "Q2 2027, expanded". */
export function headerCellName(cell: HeaderCell, expandable: boolean): string {
  if (!expandable) {
    return cell.label;
  }
  return `${cell.label}, ${cell.kind === 'group' ? 'expanded' : 'collapsed'}`;
}

/**
 * The accessible name of a group row (tech spec §10.8): "{label}, {dimension} {attribute},
 * expanded". The All row belongs to no attribute, so it reads "All, expanded".
 */
export function groupRowName(
  label: string,
  where: { readonly dimension: string; readonly attribute: string } | undefined,
  state: 'expanded' | 'collapsed' | undefined,
): string {
  const place = where === undefined ? '' : `, ${where.dimension} ${where.attribute}`;
  return `${label}${place}${state === undefined ? '' : `, ${state}`}`;
}

/**
 * The accessible name of a value cell (tech spec §10.8, UI spec §7), for example "Consensus
 * Forecast for Laptops, EMEA, Q2 2027: 1,250, overridden, held, editable".
 */
export function cellName(input: {
  measure: string;
  path: string;
  period: string;
  /** Undefined while the cell is loading. */
  value: string | undefined;
  editable: boolean;
  /** Override, hold and lock words (`stateWords`), between the value and editability. */
  states?: readonly string[];
}): string {
  if (input.value === undefined) {
    return `${input.measure} for ${input.path}, ${input.period}: loading`;
  }
  const states = (input.states ?? []).map((word) => `, ${word}`).join('');
  return `${input.measure} for ${input.path}, ${input.period}: ${input.value}${states}, ${
    input.editable ? 'editable' : 'read-only'
  }`;
}
