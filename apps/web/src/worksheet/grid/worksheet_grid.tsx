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
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { CellAddress, RowReveal } from '../interaction_store';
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
  /** The save of this cell was rejected; its message is shown next to the cell. */
  readonly rejection: string | undefined;
  /** The text is the user's value, shown before the server has confirmed it. */
  readonly pending: boolean;
}

/** Everything a notice next to a cell needs to say and do (tech spec §10.4). */
export type GridNotice =
  | {
      readonly kind: 'confirm';
      readonly cell: CellAddress;
      /** For example "Spread 150 across 26 leaf cells in proportion to current values". */
      readonly message: string;
      /** For example "3 held cells keep their values"; undefined when none are held. */
      readonly heldMessage: string | undefined;
      onApply(): void;
      onCancel(): void;
      /** The "do not ask again this session" checkbox. */
      onAskAgainChange(ask: boolean): void;
    }
  | {
      readonly kind: 'rejection';
      readonly cell: CellAddress;
      readonly message: string;
      /** The value the cell holds now, for a conflict. */
      readonly currentText: string | undefined;
      readonly canRetry: boolean;
      onRetry(): void;
      onDismiss(): void;
    };

/** The inline editor and the notices around it. The grid holds no editing logic of its own. */
export interface GridEditing {
  /** The cell with the open editor. */
  readonly cell: CellAddress | undefined;
  readonly draft: string;
  readonly selectAll: boolean;
  /** Why the draft cannot be saved; shown next to the editor. */
  readonly error: string | undefined;
  readonly notice: GridNotice | undefined;
  /** Enter, F2, a digit or a double click. `typed` is the character that opened the editor. */
  onStart(cell: CellAddress, typed?: string): void;
  onDraftChange(draft: string): void;
  /** Enter or Tab; `leaving` when the editor lost focus. */
  onCommit(options?: { leaving?: boolean }): void;
  onCancel(): void;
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
  /** A row to scroll to and highlight, and maybe focus: the current search match. */
  readonly revealed?: RowReveal | undefined;
  onViewportChange(viewport: Viewport): void;
  onToggleMember(path: NodePath): void;
  onTogglePeriod(path: NodePath): void;
  onSelectCell?(cell: CellAddress): void;
  /** Without it, the grid is read-only: no editor opens. */
  readonly editing?: GridEditing | undefined;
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
  /** The current search match (tech spec §9.5). */
  readonly highlighted: boolean;
}

/** The frozen first cell of a row: indentation, chevron, rule and level badge, or a measure label. */
const TreeCell = memo(function TreeCell({ row, labels, onToggle, highlighted }: TreeCellProps) {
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
      // Focusable from code only, so a search match can take the keyboard (tech spec §9.5).
      tabIndex={-1}
      data-row-key={row.key}
      aria-current={highlighted || undefined}
      aria-expanded={row.hasChildren ? row.expanded : undefined}
      aria-label={memberRowName(name, dimension, row.levelName, state)}
      className={cn(
        'sticky left-0 z-10 flex h-7 w-80 items-center gap-1 border-r border-b border-l-4 bg-background pr-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
        ruleClass(labels.dimensionOrder, row.dimensionId),
        highlighted && 'bg-accent text-accent-foreground',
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
      a.rejection === b.rejection &&
      a.pending === b.pending)
  );
}

/** The open editor of one cell, as the cell needs it. Primitives only, so memo can compare. */
interface CellEditorProps {
  readonly draft: string;
  readonly selectAll: boolean;
  readonly error: string | undefined;
}

/** The functions a cell calls; one stable object for the whole grid. */
interface CellHandlers {
  onDraftChange(draft: string): void;
  onCommit(options?: { leaving?: boolean }): void;
  onCancel(): void;
}

interface ValueCellProps {
  readonly rowIndex: number;
  readonly columnIndex: number;
  readonly name: string;
  readonly cell: GridCell | undefined;
  readonly selected: boolean;
  readonly editor: CellEditorProps | undefined;
  readonly notice: GridNotice | undefined;
  readonly handlers: CellHandlers | undefined;
}

/** The inline editor: an `Input` in the cell. Enter and Tab save, Escape cancels. */
function InlineEditor({
  name,
  draft,
  selectAll,
  error,
  handlers,
}: CellEditorProps & { name: string; handlers: CellHandlers }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = ref.current;
    if (input === null) {
      return;
    }
    input.focus();
    if (selectAll) {
      input.select();
    } else {
      input.setSelectionRange(input.value.length, input.value.length);
    }
    // Only on mount: later renders must not move the caret the user is typing at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Input
      ref={ref}
      value={draft}
      inputMode="decimal"
      autoComplete="off"
      aria-label={`Edit ${name}`}
      aria-invalid={error !== undefined}
      aria-describedby={error === undefined ? undefined : 'cell-draft-error'}
      className="h-6 min-w-0 border-0 bg-transparent px-1 py-0 text-right text-sm tabular-nums shadow-none focus-visible:ring-0 md:text-sm"
      onChange={(event) => handlers.onDraftChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          handlers.onCommit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          handlers.onCancel();
        } else {
          // Arrow keys and the like move the caret here, not the grid's selection.
          event.stopPropagation();
        }
      }}
      onBlur={() => handlers.onCommit({ leaving: true })}
    />
  );
}

/** The message popover of a cell: a draft error, the aggregate confirmation or a rejection. */
function CellNotice({
  notice,
  error,
}: {
  notice: GridNotice | undefined;
  error: string | undefined;
}) {
  if (notice === undefined && error === undefined) {
    return null;
  }
  const close = () => {
    if (notice?.kind === 'confirm') {
      notice.onCancel();
    } else if (notice?.kind === 'rejection') {
      notice.onDismiss();
    }
  };
  return (
    <Popover open onOpenChange={(open) => (open ? undefined : close())}>
      <PopoverAnchor asChild>
        <span aria-hidden="true" className="pointer-events-none absolute inset-0" />
      </PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="end"
        className="w-80 gap-3 text-sm"
        // The editor keeps the keyboard while its error is shown.
        onOpenAutoFocus={notice === undefined ? (event) => event.preventDefault() : undefined}
      >
        {notice === undefined ? (
          <Alert id="cell-draft-error" variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : notice.kind === 'confirm' ? (
          <>
            <p>{notice.message}</p>
            {notice.heldMessage === undefined ? null : (
              <p className="text-muted-foreground">{notice.heldMessage}</p>
            )}
            <Field orientation="horizontal">
              <Checkbox
                id="cell-confirm-skip"
                onCheckedChange={(checked) => notice.onAskAgainChange(checked !== true)}
              />
              <FieldLabel htmlFor="cell-confirm-skip" className="font-normal">
                Do not ask again this session
              </FieldLabel>
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={notice.onCancel}>
                Cancel
              </Button>
              <Button size="sm" autoFocus onClick={notice.onApply}>
                Apply
              </Button>
            </div>
          </>
        ) : (
          <>
            <Alert variant="destructive">
              <AlertCircle aria-hidden="true" />
              <AlertDescription>{notice.message}</AlertDescription>
            </Alert>
            {notice.currentText === undefined ? null : (
              <p>
                Current value: <strong className="tabular-nums">{notice.currentText}</strong>
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={notice.onDismiss}>
                Dismiss
              </Button>
              {notice.canRetry ? (
                <Button size="sm" onClick={notice.onRetry}>
                  Retry
                </Button>
              ) : null}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * One value cell. It is compared by content so that React.memo skips it
 * while other parts of the grid change (the PoC's memoisation finding); mouse events are
 * delegated to the grid root instead of being bound per cell.
 */
const ValueCell = memo(
  function ValueCell({
    rowIndex,
    columnIndex,
    name,
    cell,
    selected,
    editor,
    notice,
    handlers,
  }: ValueCellProps) {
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
    const editing = editor !== undefined && handlers !== undefined;
    return (
      <div
        role="gridcell"
        tabIndex={selected ? 0 : -1}
        aria-selected={selected}
        aria-readonly={!cell.editable}
        aria-busy={cell.pending || undefined}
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
          selected && 'border border-primary bg-accent',
          cell.rejection !== undefined && 'border border-destructive',
          (editing || cell.pending) && 'ring-2 ring-cell-edited-ring ring-inset',
        )}
      >
        {!cell.editable || cell.locked ? (
          <Lock aria-hidden="true" className="absolute left-1 size-3 text-muted-foreground" />
        ) : null}
        {cell.rejection !== undefined ? (
          <AlertCircle aria-hidden="true" className="absolute left-1 size-3 text-destructive" />
        ) : null}
        {editing ? (
          <InlineEditor name={name} handlers={handlers} {...editor} />
        ) : (
          <span className={cn('min-w-0 truncate', cell.pending && 'italic')}>{cell.text}</span>
        )}
        <CellNotice notice={notice} error={editor?.error} />
      </div>
    );
  },
  (prev, next) =>
    prev.rowIndex === next.rowIndex &&
    prev.columnIndex === next.columnIndex &&
    prev.name === next.name &&
    prev.selected === next.selected &&
    prev.notice === next.notice &&
    prev.handlers === next.handlers &&
    prev.editor?.draft === next.editor?.draft &&
    prev.editor?.selectAll === next.editor?.selectAll &&
    prev.editor?.error === next.editor?.error &&
    (prev.editor === undefined) === (next.editor === undefined) &&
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
  revealed,
  onViewportChange,
  onToggleMember,
  onTogglePeriod,
  onSelectCell,
  editing,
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

  const addressOf = useCallback(
    (target: EventTarget): CellAddress | undefined => {
      const element = (target as HTMLElement).closest<HTMLElement>('[data-cell]');
      if (element === null) {
        return undefined;
      }
      const row = model.rows[Number(element.dataset.rowIndex)];
      const column = model.columns[Number(element.dataset.columnIndex)];
      return row === undefined || column === undefined
        ? undefined
        : { rowKey: row.key, columnKey: column.key };
    },
    [model.rows, model.columns],
  );

  // The cell handlers are one stable object that reads the latest callbacks, so a keystroke in
  // the editor repaints that one cell and no other.
  const editingRef = useRef(editing);
  useLayoutEffect(() => {
    editingRef.current = editing;
  });
  const cellHandlers = useMemo<CellHandlers>(
    () => ({
      onDraftChange: (draft) => editingRef.current?.onDraftChange(draft),
      onCommit: (options) => editingRef.current?.onCommit(options),
      onCancel: () => editingRef.current?.onCancel(),
    }),
    [],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        editing === undefined ||
        editing.cell !== undefined ||
        !(event.target as HTMLElement).matches('[data-cell]')
      ) {
        return;
      }
      const cell = addressOf(event.target);
      if (cell === undefined || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      // Enter, F2 or a digit opens the editor (tech spec §10.4); a digit, sign or decimal mark
      // starts the text, anything else edits the current value.
      if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault();
        editing.onStart(cell);
      } else if (/^[0-9]$/.test(event.key) || ['-', '.', ','].includes(event.key)) {
        event.preventDefault();
        editing.onStart(cell, event.key);
      }
    },
    [editing, addressOf],
  );

  const handleDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const cell = addressOf(event.target);
      if (editing !== undefined && cell !== undefined) {
        editing.onStart(cell);
      }
    },
    [editing, addressOf],
  );

  // When the editor closes, the cell it was in takes the keyboard back.
  const editedCell = editing?.cell;
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editedCell === undefined && wasEditing.current) {
      scrollRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    }
    wasEditing.current = editedCell !== undefined;
  }, [editedCell]);

  // A cell that gains selection takes keyboard focus; the grid is a roving-tabindex widget. An
  // open editor keeps it, and the cell is compared by its keys, not by object identity.
  const selectedRow = selected?.rowKey;
  const selectedColumn = selected?.columnKey;
  useEffect(() => {
    if (selectedRow !== undefined && editedCell === undefined) {
      scrollRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    }
    // `editedCell` is not a dependency: closing the editor is handled above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRow, selectedColumn]);

  // A revealed row is scrolled into the middle of the view. With `focus`, it takes the keyboard
  // once the virtualizer has rendered it, which can take a render or two after the scroll.
  const pendingFocus = useRef<string | undefined>(undefined);
  const revealSeq = revealed?.seq;
  useEffect(() => {
    if (revealed === undefined) {
      return;
    }
    const index = model.rows.findIndex((row) => row.key === revealed.rowKey);
    if (index < 0) {
      return;
    }
    rowVirtualizer.scrollToIndex(index, { align: 'center' });
    pendingFocus.current = revealed.focus ? revealed.rowKey : undefined;
    // Only a new request scrolls; later renders leave the user's scrolling alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealSeq]);
  useEffect(() => {
    const rowKey = pendingFocus.current;
    if (rowKey === undefined) {
      return;
    }
    const element = [
      ...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-row-key]') ?? []),
    ].find((candidate) => candidate.dataset.rowKey === rowKey);
    if (element !== undefined) {
      pendingFocus.current = undefined;
      element.focus({ preventScroll: true });
    }
  });

  return (
    <div
      ref={scrollRef}
      role="grid"
      aria-label="Worksheet"
      aria-rowcount={model.rows.length + model.bands.length}
      aria-colcount={model.columns.length + 1}
      className="relative h-full min-h-0 overflow-auto bg-background"
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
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
                <TreeCell
                  row={row}
                  labels={labels}
                  onToggle={onToggleMember}
                  highlighted={revealed?.rowKey === row.key}
                />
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
                          editor={
                            editing?.cell?.rowKey === row.key &&
                            editing.cell.columnKey === column.key
                              ? {
                                  draft: editing.draft,
                                  selectAll: editing.selectAll,
                                  error: editing.error,
                                }
                              : undefined
                          }
                          notice={
                            editing?.notice?.cell.rowKey === row.key &&
                            editing.notice.cell.columnKey === column.key
                              ? editing.notice
                              : undefined
                          }
                          handlers={editing === undefined ? undefined : cellHandlers}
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
