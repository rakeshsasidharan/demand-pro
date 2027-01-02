import type { PathStep } from '@demandpro/domain';
import type {
  HeaderCell,
  MeasureRowOfPath,
  NodePath,
  ProjectedRowOfPath,
  TimeColumn,
} from '@demandpro/hierarchy';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, ChevronRight, Info, Lock } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context_menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { CellContextMenuContent } from '../../components/cell_context_menu';
import { HoldGlyph, OverrideGlyph } from '../../components/cell_glyphs';
import { ReasonForm } from '../../components/reason_form';
import type { ReasonAnswer, ReasonChoice } from '../cell_editor';
import { holdCoverage, markerTitles, overrideCoverage, stateWords } from '../cell_flags';
import { useCellDetails, type CellDetailLoader } from '../cell_detail';
import type { CellMenuAction, GridMenu } from '../cell_menu';
import { TREE_COLUMN_KEY, type CellAddress, type RowReveal } from '../interaction_store';
import { columnIndexOf, commandForKey, rowIndexOf, type GridCommand } from '../keyboard_navigation';
import type { CellRange } from '../range';
import type { AttributeWorksheetViewModel, RowAttributeView, Viewport } from '../view_model';
import {
  COLUMN_WIDTH,
  HEADER_HEIGHT,
  CHEVRON_SLOT_PX,
  INDENT_PX,
  ROW_HEIGHT,
  TREE_COLUMN_WIDTH,
  cellName,
  groupRowName,
  headerCellName,
  headerCellPath,
  visibleHeaderCells,
} from './grid_layout';

/** The tooltip of a cell, and the label of a header, in a closed period (UI spec §4.4). */
export const CLOSED_PERIOD_LABEL = 'Closed period';

/** What the grid shows in one value cell. Formatting and editability are decided by the caller. */
export interface GridCell {
  /** The formatted value, or the measure's `nullDisplay` when the value is null. */
  readonly text: string;
  readonly isNull: boolean;
  readonly editable: boolean;
  /** Why the cell is read-only; shown as its tooltip. */
  readonly reason: string | undefined;
  /** A cell above a single main item and week (UI spec §4.2). */
  readonly aggregate: boolean;
  /** The cell sits in a closed period (D13). */
  readonly locked: boolean;
  /** The save of this cell was rejected; its message is shown next to the cell. */
  readonly rejection: string | undefined;
  /** The text is the user's value, shown before the server has confirmed it. */
  readonly pending: boolean;
  /** The server's `cellFlags` for the cell: overridden and held leaves in scope. */
  readonly flags: number;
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
      /** The reason popover (UI spec §5.2): a reason `Select` and a note. */
      readonly kind: 'reason';
      readonly cell: CellAddress;
      readonly title: string;
      /** The server's explanation when it was the one that asked. */
      readonly message: string | undefined;
      readonly required: boolean;
      readonly confirmLabel: string;
      /** The active reason codes, or undefined while they load. */
      readonly reasons: readonly ReasonChoice[] | undefined;
      readonly loadError: string | undefined;
      /** The reason used last, chosen again by default. */
      readonly initialCode: string | undefined;
      onConfirm(answer: ReasonAnswer): void;
      onCancel(): void;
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
  /** The worksheet's row attributes in nesting order; a group row at level k is on k − 1. */
  readonly rowAttributes: readonly RowAttributeView[];
  measureName(measureId: string): string;
  dimensionName(dimensionId: string): string;
  /** The row's values as text, for example "Turin, Altos Computing" ("All" for the All row). */
  pathName(path: readonly PathStep[]): string;
  /** The period of a column as text, for example "Q2 2027" or "2027 total". */
  periodName(column: TimeColumn): string;
  /** Names the dimensions a measure ignores (D15), for its tooltip. */
  nonDimensionedHint(dimensionIds: readonly string[]): string;
}

export interface WorksheetGridProps {
  readonly model: AttributeWorksheetViewModel;
  readonly labels: GridLabels;
  /**
   * The loaded cell, or `undefined` while it is loading (the grid shows a shimmer). It must return
   * the function itself must change whenever any answer can change, so that the grid repaints.
   * Cells are compared by content, so a new object for an unchanged cell costs no repaint.
   */
  cellAt(row: MeasureRowOfPath, column: TimeColumn): GridCell | undefined;
  /**
   * The cell with keyboard focus: a value cell (which is also the selection) or, with the column
   * key `TREE_COLUMN_KEY`, a row's tree cell.
   */
  readonly selected?: CellAddress | undefined;
  /** The rectangle of selected cells (tech spec §10.4), including the focused one. */
  readonly selectedRange?: CellRange | undefined;
  /** A row to scroll to and highlight, and maybe focus: the current search match. */
  readonly revealed?: RowReveal | undefined;
  onViewportChange(viewport: Viewport): void;
  /** A group row's chevron: expand or collapse the row at this path (§9.2). */
  onToggleRow(path: readonly PathStep[]): void;
  onTogglePeriod(path: NodePath): void;
  onSelectCell?(cell: CellAddress): void;
  /** Shift+click: grows the selection from its anchor to this cell. */
  onExtendSelection?(cell: CellAddress): void;
  /** Ctrl/Cmd+C on a cell: the text to put on the clipboard, or undefined to leave it alone. */
  onCopy?(): string | undefined;
  /** Ctrl/Cmd+V on a cell: the clipboard text, pasted with its top-left value at the cell. */
  onPaste?(anchor: CellAddress, text: string): void;
  /** A tree cell was clicked or took focus with Tab; without it, tree cells cannot be focused. */
  onFocusTreeCell?(rowKey: string): void;
  /**
   * A navigation key (tech spec §10.7) at the focused cell; `pageSize` is the number of rows one
   * screen shows. Returns false when the browser should handle the key (Tab out of the grid).
   */
  onCommand?(command: GridCommand, pageSize: number): boolean;
  /** Without it, the grid is read-only: no editor opens. */
  readonly editing?: GridEditing | undefined;
  /** Periods that are fully closed (D13); their headers show a lock. */
  readonly closedPeriodIds?: ReadonlySet<string> | undefined;
  /** The cell context menu (UI spec §5.3); without it the grid has none. */
  readonly menu?: GridMenu | undefined;
  /**
   * The tooltip lines of a marked cell with its override and hold detail (UI spec §4.4). Called
   * only after a cell has been hovered or focused for a moment; without it the tooltips say what
   * the `cellFlags` say.
   */
  readonly loadDetail?: CellDetailLoader | undefined;
}

const DIMENSION_COLOURS = [
  { rule: 'bg-dim-1', badge: 'border-dim-1 text-dim-1' },
  { rule: 'bg-dim-2', badge: 'border-dim-2 text-dim-2' },
  { rule: 'bg-dim-3', badge: 'border-dim-3 text-dim-3' },
  { rule: 'bg-dim-4', badge: 'border-dim-4 text-dim-4' },
  { rule: 'bg-dim-5', badge: 'border-dim-5 text-dim-5' },
] as const;

/** Width of a dimension rule (UI spec §4.2) and its offset inside its level's indent. */
const RULE_PX = 3;
const RULE_OFFSET_PX = 4;

/**
 * The colour of each row level: the dimension of its row attribute, numbered by first appearance,
 * so attributes of one dimension share a colour wherever they sit (UI spec §4.2).
 */
function levelColours(
  rowAttributes: readonly RowAttributeView[],
): readonly (typeof DIMENSION_COLOURS)[number][] {
  const order: string[] = [];
  return rowAttributes.map((attribute) => {
    let index = order.indexOf(attribute.dimensionId);
    if (index < 0) {
      order.push(attribute.dimensionId);
      index = order.length - 1;
    }
    return DIMENSION_COLOURS[
      index % DIMENSION_COLOURS.length
    ] as (typeof DIMENSION_COLOURS)[number];
  });
}

/** The dimension rules of a row: one per level from the first row attribute down to `levels`. */
function DimensionRules({
  levels,
  colours,
}: {
  levels: number;
  colours: readonly (typeof DIMENSION_COLOURS)[number][];
}) {
  return (
    <>
      {Array.from({ length: levels }, (_, at) => (
        <span
          key={at}
          aria-hidden="true"
          data-rule={at + 1}
          className={cn('absolute inset-y-0', colours[at]?.rule)}
          style={{ left: at * INDENT_PX + RULE_OFFSET_PX, width: RULE_PX }}
        />
      ))}
    </>
  );
}

interface TreeCellProps {
  readonly row: ProjectedRowOfPath;
  readonly labels: GridLabels;
  readonly colours: readonly (typeof DIMENSION_COLOURS)[number][];
  readonly onToggle: (path: readonly PathStep[]) => void;
  /** The current search match (tech spec §9.5). */
  readonly highlighted: boolean;
  /** The cell has the grid's keyboard focus. */
  readonly focused: boolean;
  /** The cell is the grid's tab stop (roving tabindex). */
  readonly tabbable: boolean;
}

const TREE_CELL_FOCUS =
  'outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset';

/**
 * The frozen first cell of a row (UI spec §4.2): for a group row the indentation, the dimension
 * rules, the chevron (none at the last row attribute), the value's label and the attribute badge;
 * for a measure row the measure's label one step below its row.
 */
const TreeCell = memo(function TreeCell({
  row,
  labels,
  colours,
  onToggle,
  highlighted,
  focused,
  tabbable,
}: TreeCellProps) {
  // Every tree cell takes focus from code and with the keyboard; only the tab stop takes Tab.
  const focus = {
    tabIndex: tabbable ? 0 : -1,
    'data-row-key': row.key,
    'data-column-key': TREE_COLUMN_KEY,
    'data-focused': focused || undefined,
  };
  if (row.kind === 'measure') {
    const ignored = row.nonDimensioned;
    return (
      <div
        role="rowheader"
        {...focus}
        className={cn(
          'sticky left-0 z-10 flex h-7 w-80 items-center gap-1 border-r border-b bg-background py-0 pr-2 text-sm text-row-measure',
          TREE_CELL_FOCUS,
        )}
        style={{ paddingLeft: (row.path.length + 1) * INDENT_PX + CHEVRON_SLOT_PX }}
      >
        <DimensionRules levels={row.path.length} colours={colours} />
        <span className="min-w-0 truncate">{labels.measureName(row.measureId)}</span>
        {ignored.length > 0 ? (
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
  const state = row.hasChildren ? (row.expanded ? 'expanded' : 'collapsed') : undefined;
  const where =
    row.dimensionId === undefined || row.attributeName === undefined
      ? undefined
      : { dimension: labels.dimensionName(row.dimensionId), attribute: row.attributeName };
  const badge = row.level === 0 ? undefined : colours[row.level - 1]?.badge;
  return (
    <div
      role="rowheader"
      {...focus}
      aria-current={highlighted || undefined}
      aria-expanded={row.hasChildren ? row.expanded : undefined}
      aria-label={groupRowName(row.label, where, state)}
      className={cn(
        'sticky left-0 z-10 flex h-7 w-80 items-center gap-1 border-r border-b bg-background pr-2 text-sm font-medium',
        TREE_CELL_FOCUS,
        highlighted && 'bg-accent text-accent-foreground',
      )}
      style={{ paddingLeft: row.level * INDENT_PX }}
    >
      <DimensionRules levels={row.level} colours={colours} />
      {row.hasChildren ? (
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          // The row's tree cell is the keyboard's place; the chevron is for the mouse.
          tabIndex={-1}
          aria-label={`${state === 'expanded' ? 'Collapse' : 'Expand'} ${row.label}`}
          onMouseDown={(event) => event.preventDefault()}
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
      <span className="min-w-0 truncate">{row.label}</span>
      {where === undefined ? null : (
        <Badge variant="outline" className={cn('ml-auto shrink-0 text-xs', badge)}>
          {where.attribute}
        </Badge>
      )}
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
      a.pending === b.pending &&
      a.flags === b.flags)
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
  readonly rowKey: string;
  readonly columnKey: string;
  readonly name: string;
  readonly cell: GridCell | undefined;
  readonly selected: boolean;
  /** The cell is in the selected range but is not its focused cell. */
  readonly inRange: boolean;
  readonly editor: CellEditorProps | undefined;
  readonly notice: GridNotice | undefined;
  readonly handlers: CellHandlers | undefined;
  /** The tooltip lines with the override and hold detail, once the server has sent them. */
  readonly detail: readonly string[] | undefined;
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
function CellNotice(props: { notice: GridNotice | undefined; error: string | undefined }) {
  return props.notice === undefined && props.error === undefined ? null : (
    <CellNoticePopover {...props} />
  );
}

function CellNoticePopover({
  notice,
  error,
}: {
  notice: GridNotice | undefined;
  error: string | undefined;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  // The cell the popover hangs on; read again when the popover has gone and the anchor with it.
  const cellElement = useRef<HTMLElement | null>(null);
  useEffect(() => {
    cellElement.current = anchor.current?.closest<HTMLElement>('[data-cell]') ?? null;
  }, []);
  const close = () => {
    if (notice?.kind === 'confirm' || notice?.kind === 'reason') {
      notice.onCancel();
    } else if (notice?.kind === 'rejection') {
      notice.onDismiss();
    }
  };
  return (
    <Popover open onOpenChange={(open) => (open ? undefined : close())}>
      <PopoverAnchor asChild>
        <span ref={anchor} aria-hidden="true" className="pointer-events-none absolute inset-0" />
      </PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="end"
        className="w-80 gap-3 text-sm"
        // The editor keeps the keyboard while its error is shown.
        onOpenAutoFocus={notice === undefined ? (event) => event.preventDefault() : undefined}
        onCloseAutoFocus={(event) => {
          // There is no trigger to return to: the cell takes the keyboard back, unless the
          // answer opened something else (an editor, a dialog) that already has it.
          event.preventDefault();
          const active = document.activeElement;
          if (active === null || active === document.body) {
            cellElement.current?.focus({ preventScroll: true });
          }
        }}
      >
        {notice === undefined ? (
          <Alert id="cell-draft-error" variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : notice.kind === 'reason' ? (
          <ReasonForm
            title={notice.title}
            description={notice.message}
            reasons={notice.reasons}
            loadError={notice.loadError}
            initialCode={notice.initialCode}
            required={notice.required}
            confirmLabel={notice.confirmLabel}
            onConfirm={notice.onConfirm}
            onCancel={notice.onCancel}
          />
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
    rowKey,
    columnKey,
    name,
    cell,
    selected,
    inRange,
    editor,
    notice,
    handlers,
    detail,
  }: ValueCellProps) {
    const base =
      'group relative flex h-7 w-24 items-center justify-end border-r border-b px-2 text-sm tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset';
    // A loading cell takes focus too, so the keyboard can move across cells still on their way.
    const position = {
      tabIndex: selected ? 0 : -1,
      'aria-selected': selected || inRange,
      'aria-label': name,
      'data-cell': '',
      'data-row-index': rowIndex,
      'data-column-index': columnIndex,
      'data-row-key': rowKey,
      'data-column-key': columnKey,
    };
    if (cell === undefined) {
      return (
        <div
          role="gridcell"
          aria-busy="true"
          {...position}
          className={cn(
            base,
            inRange && 'bg-accent/60',
            selected && 'border border-primary bg-accent',
          )}
        >
          <Skeleton className="h-3 w-12" />
        </div>
      );
    }
    // A read-only measure says why; an editable one in a closed period says so (D13).
    const why =
      cell.rejection ??
      (cell.editable ? (cell.locked ? CLOSED_PERIOD_LABEL : undefined) : cell.reason);
    const title =
      [
        ...(why === undefined ? [] : [why]),
        ...(detail ?? markerTitles(cell.flags, cell.text, cell.aggregate)),
      ].join(' · ') || undefined;
    const override = overrideCoverage(cell.flags);
    const hold = holdCoverage(cell.flags);
    const editing = editor !== undefined && handlers !== undefined;
    return (
      <div
        role="gridcell"
        {...position}
        data-stamp={cell.flags === 0 ? undefined : `${String(cell.flags)}|${cell.text}`}
        aria-readonly={!cell.editable || cell.locked}
        aria-busy={cell.pending || undefined}
        title={title}
        className={cn(
          base,
          cell.aggregate && 'bg-cell-aggregate',
          cell.locked && 'bg-cell-locked',
          !cell.editable && 'text-muted-foreground',
          cell.isNull && 'text-muted-foreground',
          inRange && 'bg-accent/60',
          selected && 'border border-primary bg-accent',
          cell.rejection !== undefined && 'border border-destructive',
          (editing || cell.pending) && 'ring-2 ring-cell-edited-ring ring-inset',
        )}
      >
        {override === 'none' ? null : (
          <OverrideGlyph coverage={override} className="absolute top-0 right-0" />
        )}
        {hold === 'none' ? null : <HoldGlyph coverage={hold} className="absolute top-0 left-0.5" />}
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
    prev.rowKey === next.rowKey &&
    prev.columnKey === next.columnKey &&
    prev.name === next.name &&
    prev.selected === next.selected &&
    prev.inRange === next.inRange &&
    prev.notice === next.notice &&
    prev.handlers === next.handlers &&
    prev.detail === next.detail &&
    prev.editor?.draft === next.editor?.draft &&
    prev.editor?.selectAll === next.editor?.selectAll &&
    prev.editor?.error === next.editor?.error &&
    (prev.editor === undefined) === (next.editor === undefined) &&
    sameCell(prev.cell, next.cell),
);

function HeaderCellView({
  cell,
  columns,
  closed,
  onToggle,
}: {
  cell: HeaderCell;
  columns: readonly TimeColumn[];
  /** The period is fully closed (D13). */
  closed: boolean;
  onToggle: (path: NodePath) => void;
}) {
  const first = columns[cell.colStart];
  const expandable = cell.kind === 'group' || (cell.kind === 'period' && first?.hasChildren);
  const expanded = cell.kind === 'group';
  return (
    <div
      role="columnheader"
      aria-colspan={cell.colSpan}
      aria-label={`${headerCellName(cell, expandable === true)}${closed ? `, ${CLOSED_PERIOD_LABEL.toLowerCase()}` : ''}`}
      title={closed ? CLOSED_PERIOD_LABEL : undefined}
      className={cn(
        // Takes the pointer back from its band row, which lets clicks through (see the header).
        'pointer-events-auto absolute flex items-center justify-center gap-1 border-r border-b bg-muted px-1 text-xs font-medium',
        cell.kind === 'total' && 'bg-secondary',
        cell.partial && 'italic',
      )}
      style={{
        // Placed in its band's row, after the frozen tree column.
        left: TREE_COLUMN_WIDTH + cell.colStart * COLUMN_WIDTH,
        top: 0,
        width: cell.colSpan * COLUMN_WIDTH,
        height: cell.rowSpan * HEADER_HEIGHT,
      }}
    >
      {expandable ? (
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          // Alt+→ and Alt+← expand and collapse periods from the keyboard (tech spec §10.7).
          tabIndex={-1}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${cell.label}`}
          onClick={() => onToggle(headerCellPath(cell, columns))}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn('size-4 transition-transform', expanded && 'rotate-90')}
          />
        </Button>
      ) : null}
      {closed ? (
        <Lock aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
      ) : null}
      <span className="min-w-0 truncate">{cell.label}</span>
    </div>
  );
}

const OVERSCAN_ROWS = 8;
const OVERSCAN_COLUMNS = 3;

/**
 * The production worksheet grid (tech spec §10.5, §10.8). It draws an `AttributeWorksheetViewModel` with
 * TanStack Virtual: only the visible rows and columns are in the DOM, the tree column is frozen
 * with CSS sticky, and the time headers come from the controller's header bands. It reports
 * interactions through callbacks and contains no business rules and no API calls.
 */
export function WorksheetGrid({
  model,
  labels,
  cellAt,
  selected,
  selectedRange,
  revealed,
  onViewportChange,
  onToggleRow,
  onTogglePeriod,
  onSelectCell,
  onExtendSelection,
  onCopy,
  onPaste,
  onFocusTreeCell,
  onCommand,
  editing,
  closedPeriodIds,
  menu,
  loadDetail,
}: WorksheetGridProps) {
  const details = useCellDetails(loadDetail);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The cell the context menu was opened on, and whether it is open.
  const [menuTarget, setMenuTarget] = useState<CellAddress | undefined>(undefined);
  const [menuOpen, setMenuOpen] = useState(false);
  const chosenAction = useRef<CellMenuAction | undefined>(undefined);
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
  const colours = useMemo(() => levelColours(labels.rowAttributes), [labels.rowAttributes]);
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
  // Without columns there are no bands, but the header still has its row for "Rows".
  const headerRows = Math.max(model.bands.length, 1);
  const headerHeight = headerRows * HEADER_HEIGHT;

  /** The cell a focusable grid element stands for, from its data attributes. */
  const addressOfElement = (element: HTMLElement): CellAddress | undefined => {
    const { rowKey, columnKey } = element.dataset;
    return rowKey === undefined || columnKey === undefined ? undefined : { rowKey, columnKey };
  };

  // The latest focus, read by the event handlers without making them change on every move.
  const selectedRef = useRef(selected);
  useLayoutEffect(() => {
    selectedRef.current = selected;
  });

  /** Moves the store's focus to a cell the user clicked or tabbed to, unless it is there. */
  const takeFocus = useCallback(
    (address: CellAddress) => {
      const current = selectedRef.current;
      if (current?.rowKey === address.rowKey && current.columnKey === address.columnKey) {
        return;
      }
      if (address.columnKey === TREE_COLUMN_KEY) {
        onFocusTreeCell?.(address.rowKey);
      } else {
        onSelectCell?.(address);
      }
    },
    [onFocusTreeCell, onSelectCell],
  );

  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      extendingByMouse.current = false;
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-column-key]');
      const address = target === null ? undefined : addressOfElement(target);
      if (address === undefined) {
        return;
      }
      if (address.columnKey === TREE_COLUMN_KEY) {
        onFocusTreeCell?.(address.rowKey);
      } else if (event.shiftKey && onExtendSelection !== undefined) {
        onExtendSelection(address);
      } else {
        onSelectCell?.(address);
      }
    },
    [onExtendSelection, onFocusTreeCell, onSelectCell],
  );

  /** The cell a clipboard event is for; none inside the editor's text box, which keeps its own copy and paste. */
  const clipboardCell = (target: EventTarget): HTMLElement | null => {
    const element = target as HTMLElement;
    return element.closest('input, textarea') === null ? element.closest('[data-cell]') : null;
  };

  const handleCopy = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (onCopy === undefined || clipboardCell(event.target) === null) {
      return;
    }
    const text = onCopy();
    if (text !== undefined) {
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const cell = clipboardCell(event.target);
    if (onPaste === undefined || cell === null) {
      return;
    }
    const anchor = addressOfElement(cell);
    if (anchor !== undefined) {
      event.preventDefault();
      onPaste(anchor, event.clipboardData.getData('text/plain'));
    }
  };

  // A Shift+click grows the selection; the focus it gives the cell must not start a new one.
  const extendingByMouse = useRef(false);

  // Tab into the grid lands on its tab stop, which may not be the store's focus yet.
  const handleFocus = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      if (!target.matches('[data-column-key]') || extendingByMouse.current) {
        return;
      }
      const address = addressOfElement(target);
      if (address !== undefined) {
        takeFocus(address);
      }
    },
    [takeFocus],
  );

  /** A hover or focus on a marked cell asks for its override and hold detail after a rest. */
  const probeDetail = (target: EventTarget) => {
    const element = (target as HTMLElement).closest<HTMLElement>('[data-stamp]');
    const address = element === null ? undefined : addressOfElement(element);
    if (element === null || address === undefined) {
      details.cancel();
      return;
    }
    details.probe(address, element.dataset.stamp as string);
  };

  const addressOf = useCallback((target: EventTarget): CellAddress | undefined => {
    const element = (target as HTMLElement).closest<HTMLElement>('[data-cell]');
    return element === null ? undefined : addressOfElement(element);
  }, []);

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

  /** The rows one screen shows, for Page Up and Page Down. */
  const pageSize = (): number => {
    const height = (scrollRef.current?.clientHeight ?? 0) - headerHeight;
    return Math.max(1, Math.floor(height / ROW_HEIGHT) - 1);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    // Keys from the editor, a notice or a chevron are theirs; only a focused cell navigates.
    if (event.defaultPrevented || !target.matches('[data-column-key]')) {
      return;
    }
    const address = addressOfElement(target);
    if (address === undefined) {
      return;
    }
    const inCell = address.columnKey !== TREE_COLUMN_KEY;
    if (
      menu !== undefined &&
      inCell &&
      (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
    ) {
      // The Menu key and Shift+F10 open the same menu as a right click, at the focused cell.
      event.preventDefault();
      const box = target.getBoundingClientRect();
      target.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: box.left + box.width / 2,
          clientY: box.top + box.height / 2,
        }),
      );
      return;
    }
    if (
      inCell &&
      editing !== undefined &&
      editing.cell === undefined &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      // Enter, F2 or a digit opens the editor (tech spec §10.4); a digit, sign or decimal mark
      // starts the text, anything else edits the current value.
      if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault();
        editing.onStart(address);
        return;
      }
      if (/^[0-9]$/.test(event.key) || ['-', '.', ','].includes(event.key)) {
        event.preventDefault();
        editing.onStart(address, event.key);
        return;
      }
    }
    const command = commandForKey(event, inCell ? 'cell' : 'tree');
    if (command === undefined || onCommand === undefined) {
      return;
    }
    // The command acts on the cell that has the keyboard, which the store may not know yet.
    takeFocus(address);
    if (onCommand(command, pageSize())) {
      event.preventDefault();
    }
  };

  /** A right click on a value cell selects it, unless it is in the selection, and opens the menu. */
  const handleContextMenu = (event: React.MouseEvent<HTMLElement>) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>('[data-cell]');
    const address = element === null ? undefined : addressOfElement(element);
    if (element === null || address === undefined || element.getAttribute('aria-busy') === 'true') {
      // Only a loaded value cell has a menu; the rest of the grid has none.
      event.preventDefault();
      return;
    }
    const inSelection =
      selectedRange !== undefined &&
      Number(element.dataset.rowIndex) >= selectedRange.rowFrom &&
      Number(element.dataset.rowIndex) <= selectedRange.rowTo &&
      Number(element.dataset.columnIndex) >= selectedRange.columnFrom &&
      Number(element.dataset.columnIndex) <= selectedRange.columnTo;
    if (!inSelection) {
      takeFocus(address);
    }
    setMenuTarget(address);
  };

  const handleDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const cell = addressOf(event.target);
      if (editing !== undefined && cell !== undefined) {
        editing.onStart(cell);
      }
    },
    [editing, addressOf],
  );

  /** Focuses the rendered element of a cell; false when it is not rendered (yet). */
  const focusElement = (address: CellAddress): boolean => {
    const element = [
      ...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-column-key]') ?? []),
    ].find(
      (candidate) =>
        candidate.dataset.rowKey === address.rowKey &&
        candidate.dataset.columnKey === address.columnKey,
    );
    if (element === undefined) {
      return false;
    }
    if (document.activeElement !== element) {
      element.focus({ preventScroll: true });
    }
    return true;
  };

  // When the editor closes, the cell it was in takes the keyboard back.
  const editedCell = editing?.cell;
  const wasEditing = useRef(false);
  useEffect(() => {
    const focus = selectedRef.current;
    if (editedCell === undefined && wasEditing.current && focus !== undefined) {
      focusElement(focus);
    }
    wasEditing.current = editedCell !== undefined;
  }, [editedCell]);

  // The grid is a roving-tabindex widget: when the focus moves, the cell is scrolled into view
  // and takes the keyboard once the virtualizer has rendered it, which can take a render or two
  // after the scroll. A revealed search match is scrolled into the middle of the view instead.
  // An open editor keeps the keyboard.
  const pendingFocus = useRef<CellAddress | undefined>(undefined);
  const lastReveal = useRef<number | undefined>(undefined);
  const lastFocus = useRef<CellAddress | undefined>(undefined);
  const selectedRow = selected?.rowKey;
  const selectedColumn = selected?.columnKey;
  const revealSeq = revealed?.seq;
  useEffect(() => {
    const element = scrollRef.current;
    const newReveal = revealSeq !== undefined && revealSeq !== lastReveal.current;
    lastReveal.current = revealSeq;
    if (newReveal && revealed !== undefined) {
      const index = rowIndexOf(model.rows, revealed.rowKey);
      if (index >= 0) {
        rowVirtualizer.scrollToIndex(index, { align: 'center' });
      }
    }
    const previous = lastFocus.current;
    lastFocus.current = selected;
    const moved = previous?.rowKey !== selectedRow || previous?.columnKey !== selectedColumn;
    const revealFocus = newReveal && revealed?.focus === true && revealed.rowKey === selectedRow;
    if (
      (!moved && !revealFocus) ||
      selectedRow === undefined ||
      selectedColumn === undefined ||
      element === null
    ) {
      return;
    }
    const rowIndex = rowIndexOf(model.rows, selectedRow);
    if (rowIndex < 0) {
      return;
    }
    if (!revealFocus) {
      // Rows and columns have fixed sizes, so the cell's place needs no measuring. The sticky
      // header and tree column cover the top and the left of the scroll area.
      const top = rowIndex * ROW_HEIGHT;
      const rowSpace = element.clientHeight - headerHeight;
      if (top < element.scrollTop) {
        element.scrollTop = top;
      } else if (top + ROW_HEIGHT > element.scrollTop + rowSpace) {
        element.scrollTop = top + ROW_HEIGHT - rowSpace;
      }
      const columnIndex =
        selectedColumn === TREE_COLUMN_KEY ? -1 : columnIndexOf(model.columns, selectedColumn);
      if (columnIndex >= 0) {
        const left = columnIndex * COLUMN_WIDTH;
        const columnSpace = element.clientWidth - TREE_COLUMN_WIDTH;
        if (left < element.scrollLeft) {
          element.scrollLeft = left;
        } else if (left + COLUMN_WIDTH > element.scrollLeft + columnSpace) {
          element.scrollLeft = left + COLUMN_WIDTH - columnSpace;
        }
      }
    }
    if (editedCell === undefined) {
      pendingFocus.current = { rowKey: selectedRow, columnKey: selectedColumn };
    }
    // Only a new focus or a new reveal scrolls; later renders leave the user's scrolling alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRow, selectedColumn, revealSeq]);
  useEffect(() => {
    const address = pendingFocus.current;
    if (address === undefined) {
      return;
    }
    // Focus that already left the grid (Tab past the last cell while a jump was still rendering)
    // must not be pulled back in.
    const active = document.activeElement;
    if (
      active !== null &&
      active !== document.body &&
      scrollRef.current?.contains(active) !== true
    ) {
      pendingFocus.current = undefined;
      return;
    }
    if (focusElement(address)) {
      pendingFocus.current = undefined;
    }
  });

  // The tab stop is the focused cell while it is rendered, else the first rendered row's tree
  // cell, so that Tab always reaches the grid.
  const focusRowIndex = selected === undefined ? -1 : rowIndexOf(model.rows, selected.rowKey);
  const focusColumnIndex =
    selected === undefined || selected.columnKey === TREE_COLUMN_KEY
      ? -1
      : columnIndexOf(model.columns, selected.columnKey);
  const focusRendered =
    focusRowIndex >= firstRow &&
    focusRowIndex <= lastRow &&
    virtualRows.length > 0 &&
    (selected?.columnKey === TREE_COLUMN_KEY ||
      (focusColumnIndex >= firstColumn &&
        focusColumnIndex <= lastColumn &&
        model.rows[focusRowIndex]?.kind === 'measure'));
  const fallbackStop = focusRendered ? undefined : model.rows[firstRow]?.key;

  const grid = (
    <div
      ref={scrollRef}
      role="grid"
      aria-label="Worksheet"
      aria-rowcount={model.rows.length + headerRows}
      aria-colcount={model.columns.length + 1}
      className="relative h-full min-h-0 overflow-auto bg-background"
      onMouseDown={(event) => {
        extendingByMouse.current = event.shiftKey && onExtendSelection !== undefined;
      }}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      onCopy={handleCopy}
      onPaste={handlePaste}
      onFocus={(event) => {
        handleFocus(event);
        probeDetail(event.target);
      }}
      onBlur={details.cancel}
      onPointerOver={(event) => probeDetail(event.target)}
      onPointerLeave={details.cancel}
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
          className="sticky top-0 z-20 bg-background"
          style={{ height: headerHeight, width: TREE_COLUMN_WIDTH + columnWidth }}
        >
          {/* One row per header band, so that every column header sits in a row. A header cell
              of a period with no level below spans the bands under its own one, so a band row
              lets the pointer through to the cells of the bands above it (#205). */}
          {(model.bands.length === 0 ? [undefined] : model.bands).map((band, index) => (
            <div
              key={band?.band ?? 'empty'}
              role="row"
              aria-rowindex={index + 1}
              className="pointer-events-none absolute left-0"
              style={{
                top: index * HEADER_HEIGHT,
                height: HEADER_HEIGHT,
                width: TREE_COLUMN_WIDTH + columnWidth,
              }}
            >
              {index === 0 ? (
                <div
                  role="columnheader"
                  aria-rowspan={headerRows}
                  className="pointer-events-auto sticky left-0 z-30 flex w-80 items-end border-r border-b bg-muted px-3 pb-1 text-xs font-medium text-muted-foreground"
                  style={{ height: headerHeight }}
                >
                  Rows
                </div>
              ) : null}
              {band === undefined
                ? null
                : visibleHeaderCells(band, range).map((cell) => (
                    <HeaderCellView
                      key={cell.key}
                      cell={cell}
                      columns={model.columns}
                      closed={closedPeriodIds?.has(cell.periodId) ?? false}
                      onToggle={onTogglePeriod}
                    />
                  ))}
            </div>
          ))}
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
                aria-rowindex={virtualRow.index + headerRows + 1}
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
                  colours={colours}
                  onToggle={onToggleRow}
                  highlighted={revealed?.rowKey === row.key}
                  focused={selectedRow === row.key && selectedColumn === TREE_COLUMN_KEY}
                  tabbable={
                    fallbackStop === undefined
                      ? selectedRow === row.key && selectedColumn === TREE_COLUMN_KEY
                      : fallbackStop === row.key
                  }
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
                          rowKey={row.key}
                          columnKey={column.key}
                          name={cellName({
                            measure: measureName,
                            path: pathName,
                            period: labels.periodName(column),
                            value: cell?.text,
                            // A cell in a closed period is read-only to the user (D13).
                            editable: (cell?.editable ?? false) && !cell?.locked,
                            states: stateWords(cell?.flags ?? 0, cell?.locked ?? false),
                          })}
                          cell={cell}
                          selected={
                            selected?.rowKey === row.key && selected.columnKey === column.key
                          }
                          inRange={
                            selectedRange !== undefined &&
                            virtualRow.index >= selectedRange.rowFrom &&
                            virtualRow.index <= selectedRange.rowTo &&
                            virtualColumn.index >= selectedRange.columnFrom &&
                            virtualColumn.index <= selectedRange.columnTo &&
                            !(selected?.rowKey === row.key && selected.columnKey === column.key)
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
                          detail={
                            cell === undefined || cell.flags === 0
                              ? undefined
                              : details.linesOf(
                                  { rowKey: row.key, columnKey: column.key },
                                  `${String(cell.flags)}|${cell.text}`,
                                )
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
  if (menu === undefined) {
    return grid;
  }
  return (
    <ContextMenu
      onOpenChange={(open) => {
        setMenuOpen(open);
        if (open) {
          chosenAction.current = undefined;
        }
      }}
    >
      <ContextMenuTrigger asChild onContextMenu={handleContextMenu}>
        {grid}
      </ContextMenuTrigger>
      {menuOpen && menuTarget !== undefined ? (
        <CellContextMenuContent
          state={menu.stateAt(menuTarget)}
          onChoose={(action) => (chosenAction.current = action)}
          onClosed={() => {
            // Runs as the menu unmounts: the cell gets the keyboard back first, and then the
            // action opens its editor, popover or dialog.
            const action = chosenAction.current;
            chosenAction.current = undefined;
            focusElement(menuTarget);
            const origin =
              scrollRef.current?.querySelector<HTMLElement>(
                `[data-row-key="${CSS.escape(menuTarget.rowKey)}"][data-column-key="${CSS.escape(menuTarget.columnKey)}"]`,
              ) ?? null;
            if (action !== undefined) {
              menu.onAction(action, menuTarget, origin);
            }
          }}
        />
      ) : null}
    </ContextMenu>
  );
}
