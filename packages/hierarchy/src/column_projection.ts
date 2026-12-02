import type { DimensionIndex } from './dimension_index';
import { TIME_AXIS_ID, isExpanded, type AxisExpansion, type NodePath } from './expansion';

/** The worksheet's visible span of periods (`Worksheet.horizon`), inclusive. */
export interface TimeHorizon {
  readonly startPeriodId: string;
  readonly endPeriodId: string;
}

export interface ColumnProjectionOptions {
  /** D11: add a `ts:{id}` total column after the children of each expanded period. Default off. */
  readonly showTotals?: boolean;
  /**
   * Limits the columns to periods that overlap the horizon. A period that extends past it is
   * flagged `partial`, and its out-of-horizon children are left out. Without a horizon every
   * period is shown and none is partial.
   */
  readonly horizon?: TimeHorizon;
  /**
   * Number of top levels that are not shown as columns, for a time tree with a synthetic root
   * (the model layer's "All" above the years). Those levels are always traversed, never
   * collapsed. Default 0. Expansion depths still count from the root of `timeIndex`.
   */
  readonly firstVisibleDepth?: number;
  /** Names of the header bands, outermost first. Defaults to Year, Quarter, Month, Week. */
  readonly levelNames?: readonly string[];
}

/** One visible column of the time axis. */
export interface TimeColumn {
  /** A period column (`t:{id}`, collapsed or leaf) or the total of an expanded period (`ts:{id}`). */
  readonly kind: 'period' | 'total';
  readonly key: string;
  /** The period shown, or for a total column the expanded period it totals. */
  readonly periodId: string;
  /** Member index of {@link periodId} in the time index. */
  readonly memberIndex: number;
  /** Depth of {@link periodId} within the time index. */
  readonly depth: number;
  /** Header band of the column's own cell, counting from the first visible level. */
  readonly band: number;
  /** Single-node path of the period, in the form the expansion state uses. */
  readonly path: NodePath;
  /** Period column: it has children and can be expanded. Total column: always true. */
  readonly hasChildren: boolean;
  /** Always false for a period column (an expanded period shows its children instead). */
  readonly expanded: boolean;
  /** The period extends past the worksheet horizon. */
  readonly partial: boolean;
  /** Member indices of the header chain, from the first visible level down to the own cell. */
  readonly chain: readonly number[];
  /** For each entry of {@link chain}: whether that period extends past the horizon. */
  readonly chainPartial: readonly boolean[];
}

export interface HeaderCell {
  /** `t:`/`ts:` column key for the column's own cell, `g:{id}` for a group over several columns. */
  readonly key: string;
  readonly kind: 'group' | 'period' | 'total';
  readonly band: number;
  /** First column index (0-based) the cell covers, and how many columns. */
  readonly colStart: number;
  readonly colSpan: number;
  /** A cell that sits at a shallower depth than the deepest band spans the bands below it. */
  readonly rowSpan: number;
  readonly periodId: string;
  readonly label: string;
  readonly partial: boolean;
}

export interface HeaderBand {
  readonly band: number;
  readonly levelName: string;
  readonly cells: readonly HeaderCell[];
}

const DEFAULT_LEVEL_NAMES = ['Year', 'Quarter', 'Month', 'Week'] as const;
const TOTAL_LABEL = 'Total';

interface Resolved {
  lo: number;
  hi: number;
}

function resolveHorizon(timeIndex: DimensionIndex, horizon: TimeHorizon): Resolved {
  const start = timeIndex.idToIndex.get(horizon.startPeriodId);
  const end = timeIndex.idToIndex.get(horizon.endPeriodId);
  if (start === undefined)
    throw new RangeError(`unknown horizon start period "${horizon.startPeriodId}"`);
  if (end === undefined)
    throw new RangeError(`unknown horizon end period "${horizon.endPeriodId}"`);
  const lo = timeIndex.leafLo[start] as number;
  const hi = timeIndex.leafHi[end] as number;
  if (hi <= lo) {
    throw new RangeError(
      `horizon end "${horizon.endPeriodId}" is before its start "${horizon.startPeriodId}"`,
    );
  }
  return { lo, hi };
}

/**
 * Projects the time axis into visible columns (tech spec §9.4).
 *
 * A collapsed period, or a leaf, emits one `t:{id}` column. An expanded period emits its
 * children instead, followed by a `ts:{id}` total column when `showTotals` is on. Periods are
 * expanded by the global time depth and by per-period overrides, so quarters, months and weeks
 * can be mixed freely (PS scenario C).
 */
export function projectColumns(
  timeIndex: DimensionIndex,
  expansion: AxisExpansion,
  options: ColumnProjectionOptions = {},
): TimeColumn[] {
  const showTotals = options.showTotals ?? false;
  const firstVisible = options.firstVisibleDepth ?? 0;
  if (!Number.isInteger(firstVisible) || firstVisible < 0) {
    throw new RangeError(`firstVisibleDepth must be a non-negative integer, got ${firstVisible}`);
  }
  const horizon =
    options.horizon === undefined ? undefined : resolveHorizon(timeIndex, options.horizon);

  const columns: TimeColumn[] = [];
  const chain: number[] = [];
  const chainPartial: boolean[] = [];

  const pathOf = (member: number): NodePath => [
    {
      dimensionId: TIME_AXIS_ID,
      memberId: timeIndex.ids[member] as string,
      depth: timeIndex.depth[member] as number,
    },
  ];
  const isPartial = (member: number): boolean =>
    horizon !== undefined &&
    ((timeIndex.leafLo[member] as number) < horizon.lo ||
      (timeIndex.leafHi[member] as number) > horizon.hi);
  const isOutside = (member: number): boolean =>
    horizon !== undefined &&
    ((timeIndex.leafHi[member] as number) <= horizon.lo ||
      (timeIndex.leafLo[member] as number) >= horizon.hi);

  const visit = (member: number): void => {
    if (isOutside(member)) return;
    const depth = timeIndex.depth[member] as number;
    const id = timeIndex.ids[member] as string;
    const children = timeIndex.children[member] as Int32Array;
    const hasChildren = children.length > 0;
    const visible = depth >= firstVisible;
    const expanded = hasChildren && (!visible || isExpanded(expansion, pathOf(member)));
    if (visible) {
      chain.push(member);
      chainPartial.push(isPartial(member));
    }
    if (!expanded) {
      columns.push({
        kind: 'period',
        key: `t:${id}`,
        periodId: id,
        memberIndex: member,
        depth,
        band: depth - firstVisible,
        path: pathOf(member),
        hasChildren,
        expanded: false,
        partial: isPartial(member),
        chain: [...chain],
        chainPartial: [...chainPartial],
      });
    } else {
      for (const child of children) visit(child);
      if (showTotals && visible) {
        columns.push({
          kind: 'total',
          key: `ts:${id}`,
          periodId: id,
          memberIndex: member,
          depth,
          band: depth - firstVisible + 1,
          path: pathOf(member),
          hasChildren: true,
          expanded: true,
          partial: isPartial(member),
          chain: [...chain],
          chainPartial: [...chainPartial],
        });
      }
    }
    if (visible) {
      chain.pop();
      chainPartial.pop();
    }
  };

  for (const root of timeIndex.roots) visit(root);
  return columns;
}

/** Number of header bands for a time index: one per visible level. */
export function bandCountOf(timeIndex: DimensionIndex, firstVisibleDepth = 0): number {
  return Math.max(0, timeIndex.maxDepth + 1 - firstVisibleDepth);
}

/**
 * Builds the multi-band header for `columns` (tech spec §9.4): one band per level, outermost
 * first. A group cell covers the columns of an expanded period. A collapsed period, or a
 * total column, sits in the band of its own level and spans the bands below it, so mixed
 * depths line up for any combination of expanded and collapsed periods.
 */
export function buildHeaderBands(
  columns: readonly TimeColumn[],
  timeIndex: DimensionIndex,
  options: Pick<ColumnProjectionOptions, 'firstVisibleDepth' | 'levelNames'> = {},
): HeaderBand[] {
  const firstVisible = options.firstVisibleDepth ?? 0;
  const bandCount = bandCountOf(timeIndex, firstVisible);
  const levelNames = options.levelNames ?? DEFAULT_LEVEL_NAMES;
  const bands: HeaderBand[] = [];
  for (let band = 0; band < bandCount; band++) {
    const cells: HeaderCell[] = [];
    let open:
      { member: number; cell: { -readonly [K in keyof HeaderCell]: HeaderCell[K] } } | undefined;
    columns.forEach((column, position) => {
      if (column.band < band) {
        // Covered by the row span of a cell in a band above.
        open = undefined;
        return;
      }
      if (column.band === band) {
        open = undefined;
        cells.push({
          key: column.key,
          kind: column.kind,
          band,
          colStart: position,
          colSpan: 1,
          rowSpan: bandCount - band,
          periodId: column.periodId,
          label:
            column.kind === 'total' ? TOTAL_LABEL : (timeIndex.names[column.memberIndex] as string),
          partial: column.partial,
        });
        return;
      }
      const member = column.chain[band] as number;
      if (open !== undefined && open.member === member) {
        open.cell.colSpan += 1;
        return;
      }
      const cell = {
        key: `g:${timeIndex.ids[member] as string}`,
        kind: 'group' as const,
        band,
        colStart: position,
        colSpan: 1,
        rowSpan: 1,
        periodId: timeIndex.ids[member] as string,
        label: timeIndex.names[member] as string,
        partial: column.chainPartial[band] ?? false,
      };
      cells.push(cell);
      open = { member, cell };
    });
    bands.push({ band, levelName: levelNames[band] ?? `Level ${band + 1}`, cells });
  }
  return bands;
}

export interface ProjectedTimeAxis {
  readonly columns: readonly TimeColumn[];
  readonly bands: readonly HeaderBand[];
}

/** Memoizes {@link projectColumns} and {@link buildHeaderBands} on the identity of their inputs. */
export function createColumnProjector(): (
  timeIndex: DimensionIndex,
  expansion: AxisExpansion,
  options?: ColumnProjectionOptions,
) => ProjectedTimeAxis {
  let last:
    | {
        timeIndex: DimensionIndex;
        expansion: AxisExpansion;
        options: ColumnProjectionOptions;
        result: ProjectedTimeAxis;
      }
    | undefined;
  const sameOptions = (a: ColumnProjectionOptions, b: ColumnProjectionOptions): boolean =>
    a.showTotals === b.showTotals &&
    a.firstVisibleDepth === b.firstVisibleDepth &&
    a.levelNames === b.levelNames &&
    (a.horizon === b.horizon ||
      (a.horizon?.startPeriodId === b.horizon?.startPeriodId &&
        a.horizon?.endPeriodId === b.horizon?.endPeriodId));
  return (timeIndex, expansion, options = {}) => {
    if (
      last &&
      last.timeIndex === timeIndex &&
      last.expansion === expansion &&
      sameOptions(last.options, options)
    ) {
      return last.result;
    }
    const columns = projectColumns(timeIndex, expansion, options);
    const result = { columns, bands: buildHeaderBands(columns, timeIndex, options) };
    last = { timeIndex, expansion, options, result };
    return result;
  };
}
