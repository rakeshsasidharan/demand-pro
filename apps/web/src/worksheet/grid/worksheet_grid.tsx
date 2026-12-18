import type {
  HeaderCell,
  MemberRow,
  NodePath,
  ProjectedRow,
  TimeColumn,
} from '@demandpro/hierarchy';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, ChevronRight, Info, Lock } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { CellAddress } from '../interaction_store';
import type { Viewport, WorksheetViewModel } from '../view_model';
import {
  COLUMN_WIDTH,
  HEADER_HEIGHT,
  CHEVRON_SLOT_PX,
  INDENT_PX,
  ROW_HEIGHT,
  TREE_COLUMN_WIDTH,
  cellName,
  headerCellName,
  headerCellPath,
  memberRowName,
  visibleHeaderCells,
} from './grid_layout';

/** What the grid shows in one value cell. Formatting and editability are decided by the caller. */
export interface GridCell {
  /** The formatted value, or the measure's `nullDisplay` when the value is null. */
  readonly text: string;
  readonly isNull: boolean;
  readonly editable: boolean;
  /** Why the cell is read-only; shown as its tooltip. */
  readonly reason: string | undefined;
  /** A cell above the leaf on either axis (UI spec §4.2). */
  readonly aggregate: boolean;
  /** The cell sits in a closed period (D13). */
  readonly locked: boolean;
  /** The save of this cell was rejected; the message is shown as its tooltip. */
  readonly rejection: string | undefined;
}

/** Names the grid needs; the adapter holds no model data of its own. */
export interface GridLabels {
  /** Row dimension ids, outermost first; picks the colour of each dimension's rule. */
  readonly dimensionOrder: readonly string[];
  memberName(row: MemberRow): string;
  measureName(measureId: string): string;
  dimensionName(dimensionId: string): string;
  /** The row's members as text, for example "Laptops, EMEA", for cell names. */
  pathName(path: NodePath): string;
  /** The period of a column as text, for example "Q2 2027" or "2027 total". */
  periodName(column: TimeColumn): string;
  /** Names the dimensions a measure ignores (D15), for its tooltip. */
  nonDimensionedHint(dimensionIds: readonly string[]): string;
}

export interface WorksheetGridProps {
  readonly model: WorksheetViewModel;
  readonly labels: GridLabels;
  /**
   * The loaded cell, or `undefined` while it is loading (the grid shows a shimmer). It must return
   * the function itself must change whenever any answer can change, so that the grid repaints.
   * Cells are compared by content, so a new object for an unchanged cell costs no repaint.
   */
  cellAt(row: Extract<ProjectedRow, { kind: 'measure' }>, column: TimeColumn): GridCell | undefined;
  readonly selected?: CellAddress | undefined;
  onViewportChange(viewport: Viewport): void;
  onToggleMember(path: NodePath): void;
  onTogglePeriod(path: NodePath): void;
  onSelectCell?(cell: CellAddress): void;
}

const DIMENSION_RULES = [
  'border-l-dim-1',
  'border-l-dim-2',
  'border-l-dim-3',
  'border-l-dim-4',
  'border-l-dim-5',
] as const;

function ruleClass(order: readonly string[], dimensionId: string): string {
  const index = order.indexOf(dimensionId);
  return DIMENSION_RULES[(index < 0 ? 0 : index) % DIMENSION_RULES.length] as string;
}

interface TreeCellProps {
  readonly row: ProjectedRow;
  readonly labels: GridLabels;
  readonly onToggle: (path: NodePath) => void;
}

/** The frozen first cell of a row: indentation, chevron, rule and level badge, or a measure label. */
const TreeCell = memo(function TreeCell({ row, labels, onToggle }: TreeCellProps) {
  if (row.kind === 'measure') {
    const ignored = row.nonDimensioned;
    const memberDepth = row.path[row.path.length - 1]?.depth ?? 0;
    return (
      <div
        role="rowheader"
        className="sticky left-0 z-10 flex h-7 w-80 items-center gap-1 border-r border-b bg-background py-0 pr-2 text-sm text-row-measure"
        style={{ paddingLeft: (memberDepth + 1) * INDENT_PX + CHEVRON_SLOT_PX }}
      >
        <span className="min-w-0 truncate">{labels.measureName(row.measureId)}</span>
        {ignored !== undefined && ignored.length > 0 ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Info
                aria-label={labels.nonDimensionedHint(ignored)}
                role="img"
                className="size-3.5 shrink-0"
              />
            </TooltipTrigger>
            <TooltipContent>{labels.nonDimensionedHint(ignored)}</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
    );
  }
  const name = labels.memberName(row);
  const dimension = labels.dimensionName(row.dimensionId);
  const state = row.hasChildren ? (row.expanded ? 'expanded' : 'collapsed') : undefined;
  return (
    <div
      role="rowheader"
      aria-expanded={row.hasChildren ? row.expanded : undefined}
      aria-label={memberRowName(name, dimension, row.levelName, state)}
      className={cn(
        'sticky left-0 z-10 flex h-7 w-80 items-center gap-1 border-r border-b border-l-4 bg-background pr-2 text-sm font-medium',
        ruleClass(labels.dimensionOrder, row.dimensionId),
      )}
      style={{ paddingLeft: row.depth * INDENT_PX }}
    >
      {row.hasChildren ? (
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          aria-label={`${state === 'expanded' ? 'Collapse' : 'Expand'} ${name}`}
          onClick={() => onToggle(row.path)}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn('size-4 transition-transform', row.expanded && 'rotate-90')}
          />
        </Button>
      ) : (
        <span aria-hidden="true" className="size-6 shrink-0" />
      )}
      <span className="min-w-0 truncate">{name}</span>
      <Badge variant="outline" className="ml-auto shrink-0">
        {row.levelName}
      </Badge>
    </div>
  );
});

function sameCell(a: GridCell | undefined, b: GridCell | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.text === b.text &&
      a.isNull === b.isNull &&
      a.editable === b.editable &&
      a.reason === b.reason &&
      a.aggregate === b.aggregate &&
      a.locked === b.locked &&
      a.rejection === b.rejection)
  );
}

interface ValueCellProps {
  readonly rowIndex: number;
  readonly columnIndex: number;
  readonly name: string;
  readonly cell: GridCell | undefined;
  readonly selected: boolean;
}

/**
 * One value cell. It is compared by content so that React.memo skips it
 * while other parts of the grid change (the PoC's memoisation finding); mouse events are
 * delegated to the grid root instead of being bound per cell.
 */
const ValueCell = memo(
  function ValueCell({ rowIndex, columnIndex, name, cell, selected }: ValueCellProps) {
    const base =
      'group relative flex h-7 w-24 items-center justify-end border-r border-b px-2 text-sm tabular-nums outline-none';
    if (cell === undefined) {
      return (
        <div
          role="gridcell"
          aria-busy="true"
          aria-label={name}
          data-cell=""
          data-row-index={rowIndex}
          data-column-index={columnIndex}
          className={base}
        >
          <Skeleton className="h-3 w-12" />
        </div>
      );
    }
    const title = cell.rejection ?? (cell.editable ? undefined : cell.reason);
    return (
      <div
        role="gridcell"
        tabIndex={selected ? 0 : -1}
        aria-selected={selected}
        aria-readonly={!cell.editable}
        aria-label={name}
        title={title}
        data-cell=""
        data-row-index={rowIndex}
        data-column-index={columnIndex}
        className={cn(
          base,
          'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
          cell.aggregate && 'bg-cell-aggregate',
          cell.locked && 'bg-cell-locked',
          !cell.editable && 'text-muted-foreground',
          cell.isNull && 'text-muted-foreground',
          cell.rejection !== undefined && 'border border-destructive',
          selected && 'border border-primary bg-accent',
        )}
      >
        {!cell.editable || cell.locked ? (
          <Lock
            aria-hidden="true"
            className="absolute left-1 size-3 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
          />
        ) : null}
        {cell.rejection !== undefined ? (
          <AlertCircle aria-hidden="true" className="absolute left-1 size-3 text-destructive" />
        ) : null}
        <span className="min-w-0 truncate">{cell.text}</span>
      </div>
    );
  },
  (prev, next) =>
    prev.rowIndex === next.rowIndex &&
    prev.columnIndex === next.columnIndex &&
    prev.name === next.name &&
    prev.selected === next.selected &&
    sameCell(prev.cell, next.cell),
);

function HeaderCellView({
  cell,
  columns,
  onToggle,
}: {
  cell: HeaderCell;
  columns: readonly TimeColumn[];
  onToggle: (path: NodePath) => void;
}) {
  const first = columns[cell.colStart];
  const expandable = cell.kind === 'group' || (cell.kind === 'period' && first?.hasChildren);
  const expanded = cell.kind === 'group';
  return (
    <div
      role="columnheader"
      aria-colspan={cell.colSpan}
      aria-label={headerCellName(cell, expandable === true)}
      className={cn(
        'absolute flex items-center justify-center gap-1 border-r border-b bg-muted px-1 text-xs font-medium',
        cell.kind === 'total' && 'bg-secondary',
        cell.partial && 'italic',
      )}
      style={{
        left: cell.colStart * COLUMN_WIDTH,
        top: cell.band * HEADER_HEIGHT,
        width: cell.colSpan * COLUMN_WIDTH,
        height: cell.rowSpan * HEADER_HEIGHT,
      }}
    >
      {expandable ? (
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${cell.label}`}
          onClick={() => onToggle(headerCellPath(cell, columns))}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn('size-4 transition-transform', expanded && 'rotate-90')}
          />
        </Button>
      ) : null}
      <span className="min-w-0 truncate">{cell.label}</span>
    </div>
  );
}

const OVERSCAN_ROWS = 8;
const OVERSCAN_COLUMNS = 3;

/**
 * The production worksheet grid (tech spec §10.5, §10.8). It draws a `WorksheetViewModel` with
 * TanStack Virtual: only the visible rows and columns are in the DOM, the tree column is frozen
 * with CSS sticky, and the time headers come from the controller's header bands. It reports
 * interactions through callbacks and contains no business rules and no API calls.
 */
export function WorksheetGrid({
  model,
  labels,
  cellAt,
  selected,
  onViewportChange,
  onToggleMember,
  onTogglePeriod,
  onSelectCell,
}: WorksheetGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // TanStack Virtual's functions are not memoizable; the grid does not use the React Compiler.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: model.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN_ROWS,
  });
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: model.columns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => COLUMN_WIDTH,
    overscan: OVERSCAN_COLUMNS,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  const virtualColumns = columnVirtualizer.getVirtualItems();

  const firstRow = virtualRows[0]?.index ?? 0;
  const lastRow = virtualRows[virtualRows.length - 1]?.index ?? 0;
  const firstColumn = virtualColumns[0]?.index ?? 0;
  const lastColumn = virtualColumns[virtualColumns.length - 1]?.index ?? 0;
  const report = useRef(onViewportChange);
  useLayoutEffect(() => {
    report.current = onViewportChange;
  });
  useEffect(() => {
    if (model.rows.length === 0 || model.columns.length === 0) {
      return;
    }
    report.current({ firstRow, lastRow, firstColumn, lastColumn });
  }, [firstRow, lastRow, firstColumn, lastColumn, model.rows.length, model.columns.length]);

  const range = useMemo(
    () => ({ first: firstColumn, last: lastColumn }),
    [firstColumn, lastColumn],
  );
  const columnWidth = model.columns.length * COLUMN_WIDTH;
  const headerHeight = Math.max(model.bands.length, 1) * HEADER_HEIGHT;

  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-cell]');
      if (target === null || onSelectCell === undefined) {
        return;
      }
      const row = model.rows[Number(target.dataset.rowIndex)];
      const column = model.columns[Number(target.dataset.columnIndex)];
      if (row !== undefined && column !== undefined) {
        onSelectCell({ rowKey: row.key, columnKey: column.key });
      }
    },
    [model.rows, model.columns, onSelectCell],
  );

  // A cell that gains selection takes keyboard focus; the grid is a roving-tabindex widget.
  useEffect(() => {
    if (selected !== undefined) {
      scrollRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    }
  }, [selected]);

  return (
    <div
      ref={scrollRef}
      role="grid"
      aria-label="Worksheet"
      aria-rowcount={model.rows.length + model.bands.length}
      aria-colcount={model.columns.length + 1}
      className="relative h-full min-h-0 overflow-auto bg-background"
      onClick={handleClick}
    >
      <div
        className="relative"
        style={{
          width: TREE_COLUMN_WIDTH + columnWidth,
          height: headerHeight + rowVirtualizer.getTotalSize(),
        }}
      >
        <div
          role="rowgroup"
          className="sticky top-0 z-20 flex bg-background"
          style={{ height: headerHeight, width: TREE_COLUMN_WIDTH + columnWidth }}
        >
          <div
            role="columnheader"
            className="sticky left-0 z-30 flex w-80 shrink-0 items-end border-r border-b bg-muted px-3 pb-1 text-xs font-medium text-muted-foreground"
          >
            Rows
          </div>
          <div className="relative" style={{ width: columnWidth, height: headerHeight }}>
            {model.bands.map((band) =>
              visibleHeaderCells(band, range).map((cell) => (
                <HeaderCellView
                  key={cell.key}
                  cell={cell}
                  columns={model.columns}
                  onToggle={onTogglePeriod}
                />
              )),
            )}
          </div>
        </div>
        <div role="rowgroup">
          {virtualRows.map((virtualRow) => {
            const row = model.rows[virtualRow.index];
            if (row === undefined) {
              return null;
            }
            // Shared by every cell of the row, so built once per row, not once per cell (#127).
            const measureName = row.kind === 'measure' ? labels.measureName(row.measureId) : '';
            const pathName = row.kind === 'measure' ? labels.pathName(row.path) : '';
            return (
              <div
                key={row.key}
                role="row"
                aria-rowindex={virtualRow.index + model.bands.length + 1}
                className="absolute left-0 flex"
                style={{
                  top: headerHeight + virtualRow.start,
                  height: ROW_HEIGHT,
                  width: TREE_COLUMN_WIDTH + columnWidth,
                }}
              >
                <TreeCell row={row} labels={labels} onToggle={onToggleMember} />
                {row.kind === 'measure' ? (
                  <>
                    <div
                      className="shrink-0"
                      style={{ width: virtualColumns[0]?.start ?? 0 }}
                      aria-hidden="true"
                    />
                    {virtualColumns.map((virtualColumn) => {
                      const column = model.columns[virtualColumn.index];
                      if (column === undefined) {
                        return null;
                      }
                      const cell = cellAt(row, column);
                      return (
                        <ValueCell
                          key={column.key}
                          rowIndex={virtualRow.index}
                          columnIndex={virtualColumn.index}
                          name={cellName({
                            measure: measureName,
                            path: pathName,
                            period: labels.periodName(column),
                            value: cell?.text,
                            editable: cell?.editable ?? false,
                          })}
                          cell={cell}
                          selected={
                            selected?.rowKey === row.key && selected.columnKey === column.key
                          }
                        />
                      );
                    })}
                  </>
                ) : (
                  <div aria-hidden="true" className="flex-1 border-b bg-muted/40" />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
