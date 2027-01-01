import type { AttributeWorksheet, PathStep, RowPath } from '@demandpro/domain';
import {
  TIME_AXIS_ID,
  buildRowTuples,
  createAttributeRowProjector,
  createColumnProjector,
  isAttributeFilterActive,
  resolveRowAxes,
  rowPathKey,
  searchRowPaths,
  type AttributeDimensionIndex,
  type AttributeProjectionMeasure,
  type AttributeRowFilter,
  type DimensionIndex,
  type NodePath,
  type RowAxis,
  type ProjectedRowOfPath,
  type RowSort,
  type RowTuples,
  type TimeColumn,
  type TupleCube,
} from '@demandpro/hierarchy';
import { TREE_COLUMN_KEY, type CellAddress, type InteractionStore } from './interaction_store';
import type { AttributeWorksheetStore } from './attribute_worksheet_store';
import { GridNavigator, columnIndexOf, rowIndexOf, type GridCommand } from './keyboard_navigation';
import type {
  AttributeCellRequest,
  AttributeWorksheetViewModel,
  RowAttributeView,
  Viewport,
} from './view_model';

/** Rows and columns fetched beyond the visible ones (tech spec §10.2). */
export const OVERSCAN_ROWS = 20;
export const OVERSCAN_COLUMNS = 5;
/** Viewport changes are coalesced for this long before cells are requested. */
export const VIEWPORT_DEBOUNCE_MS = 30;

export interface Scheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The plain move each Shift+arrow command makes with the far end of the selection. */
const EXTEND_MOVES = {
  extendUp: 'up',
  extendDown: 'down',
  extendLeft: 'left',
  extendRight: 'right',
} as const satisfies Record<string, GridCommand>;

export interface AttributeWorksheetControllerOptions {
  readonly worksheet: AttributeWorksheet;
  readonly store: AttributeWorksheetStore;
  readonly interaction: InteractionStore;
  /** Every standard dimension the worksheet's rows or cubes use, by id (§9.1). */
  readonly dimensions: ReadonlyMap<string, AttributeDimensionIndex>;
  readonly timeIndex: DimensionIndex;
  /** The intersections of every cube the worksheet's measures use, as main item positions (D17). */
  readonly cubes: readonly TupleCube[];
  readonly measures: readonly AttributeProjectionMeasure[];
  /** Names of the time header bands, outermost first. */
  readonly timeLevelNames?: readonly string[];
  /**
   * Time levels above the first visible one, for a time tree with a synthetic root "All"
   * (the model always has one). Default 1.
   */
  readonly firstVisibleTimeDepth?: number;
  /** Replaceable for tests; defaults to the platform timers. */
  readonly scheduler?: Scheduler;
}

/** One choice of the row depth select: "All" (0), then each row attribute (UI spec §4.1). */
export interface RowDepthOption {
  readonly depth: number;
  readonly label: string;
}

/** A value a row filter can choose, in the attribute's sort order. */
export interface FilterValueOption {
  readonly id: string;
  readonly code: string;
  readonly label: string;
}

/** The value picker of one attribute of a row dimension (on the rows or not, §9.5). */
export interface FilterAttributeOption {
  readonly dimensionId: string;
  readonly attributeId: string;
  readonly name: string;
  /** True for the dimension's main item, whose values are the main items themselves. */
  readonly mainItem: boolean;
  readonly values: readonly FilterValueOption[];
}

export interface AttributeSearchResult {
  /** Every path where a matching value appears, in row order. */
  readonly matches: readonly RowPath[];
  /** True when more matches exist than the limit. */
  readonly truncated: boolean;
}

/** Matches returned by `search` when no limit is given. */
const DEFAULT_SEARCH_LIMIT = 1000;

type Listener = () => void;

function inSortOrder<T>(
  sortOrders: readonly number[],
  labels: readonly string[],
  make: (at: number) => T,
): T[] {
  return sortOrders
    .map((_, at) => at)
    .sort(
      (a, b) =>
        (sortOrders[a] as number) - (sortOrders[b] as number) ||
        (labels[a] as string).localeCompare(labels[b] as string) ||
        a - b,
    )
    .map(make);
}

/**
 * The worksheet controller for rows grouped by attributes (tech spec D28, §10.2). It turns the
 * persisted view state into an `AttributeWorksheetViewModel` with the attribute row engine of
 * `packages/hierarchy` (`buildRowTuples`, `createAttributeRowProjector`, `searchRowPaths`), applies
 * row and time commands to the store, maps the grid's keyboard commands to them (§10.7), and
 * tells its owner which cells the viewport needs. It imports neither React nor a grid library,
 * so any grid adapter can drive it.
 *
 * The row tuples are built once per set of chosen filter values; a toggle only projects the
 * toggled row's subtree again, so an expand or collapse stays inside one frame at 50k
 * intersections (§12).
 */
export class AttributeWorksheetController {
  private readonly projectRows = createAttributeRowProjector();
  private readonly projectColumns = createColumnProjector();
  private readonly navigator = new GridNavigator();
  private readonly scheduler: Scheduler;
  private readonly firstVisibleTimeDepth: number;
  private readonly axes: readonly RowAxis[];
  private readonly rowAttributes: readonly RowAttributeView[];
  private readonly listeners = new Set<Listener>();
  private readonly cellRequestListeners = new Set<(request: AttributeCellRequest) => void>();
  private readonly unsubscribe: () => void;
  private tuples: { values: AttributeRowFilter['values']; tuples: RowTuples } | undefined;
  private viewModel: { source: unknown[]; model: AttributeWorksheetViewModel } | undefined;
  private viewport: Viewport | undefined;
  private pendingViewport: unknown;
  private disposed = false;

  constructor(private readonly options: AttributeWorksheetControllerOptions) {
    this.scheduler = options.scheduler ?? {
      setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
    };
    this.firstVisibleTimeDepth = options.firstVisibleTimeDepth ?? 1;
    this.axes = resolveRowAxes(options.worksheet.rows, options.dimensions);
    this.rowAttributes = this.axes.map((axis) => ({
      dimensionId: axis.dimensionId,
      attributeId: axis.attributeId,
      name: axis.name,
    }));
    this.unsubscribe = options.store.subscribe(() => {
      this.listeners.forEach((listener) => listener());
      // New structure means new cells may be visible.
      if (this.viewport !== undefined) {
        this.scheduleCellRequest();
      }
    });
  }

  get timeAxisId(): string {
    return TIME_AXIS_ID;
  }

  /** The current view model. Equal state gives the identical object, so renders can be skipped. */
  getViewModel(): AttributeWorksheetViewModel {
    const { options } = this;
    const state = options.store.getState();
    const source = [
      state.scenarioId,
      state.rowExpansion,
      state.timeExpansion,
      state.filter,
      state.sort,
      state.showTotals,
    ];
    const last = this.viewModel;
    if (last !== undefined && last.source.every((value, at) => value === source[at])) {
      return last.model;
    }
    const worksheet = options.worksheet;
    const rows = this.projectRows({
      tuples: this.rowTuples(state.filter),
      axes: this.axes,
      expansion: state.rowExpansion,
      measures: options.measures,
      hideNonDimensionedMeasures: worksheet.hideNonDimensionedMeasures,
      sort: state.sort,
      ...(state.filter === undefined ? {} : { filter: state.filter }),
    });
    const { columns, bands } = this.projectColumns(options.timeIndex, state.timeExpansion, {
      showTotals: state.showTotals,
      horizon: worksheet.horizon,
      firstVisibleDepth: this.firstVisibleTimeDepth,
      ...(options.timeLevelNames === undefined ? {} : { levelNames: options.timeLevelNames }),
    });
    const model: AttributeWorksheetViewModel = {
      worksheetId: worksheet.id,
      scenarioId: state.scenarioId,
      rowAttributes: this.rowAttributes,
      rows,
      columns,
      bands,
      showTotals: state.showTotals,
      filtered: isAttributeFilterActive(state.filter),
    };
    this.viewModel = { source, model };
    return model;
  }

  /** Calls `listener` whenever the view state changes. Returns the unsubscribe function. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Calls `listener` with the cells to fetch after a viewport or structure change settles. */
  onCellRequest(listener: (request: AttributeCellRequest) => void): () => void {
    this.cellRequestListeners.add(listener);
    return () => void this.cellRequestListeners.delete(listener);
  }

  // --- Events from the grid adapter ----------------------------------------------------------

  /** The visible range changed (scrolling, resizing). Requests are debounced by 30 ms. */
  setViewport(viewport: Viewport): void {
    this.viewport = viewport;
    this.scheduleCellRequest();
  }

  /** Expands or collapses a group row; only that row's override changes (§9.2). */
  toggleRow(path: readonly PathStep[]): void {
    this.options.store.getState().toggleRow(path);
  }

  togglePeriod(path: NodePath): void {
    this.options.store.getState().toggleColumn(path);
  }

  // --- Toolbar commands ----------------------------------------------------------------------

  /** The row depth select: "All", then each row attribute in nesting order. */
  rowDepthOptions(): RowDepthOption[] {
    return [
      { depth: 0, label: 'All' },
      ...this.axes.map((axis, at) => ({ depth: at + 1, label: axis.name })),
    ];
  }

  /** D4: shows the rows down to `depth` row attributes (0: All only) and clears the overrides. */
  setRowDepth(depth: number): void {
    this.options.store.getState().setRowDepth(depth);
  }

  /** The row depth, from 0 (All only) to the number of row attributes. */
  rowDepth(): number {
    return this.options.store.getState().rowExpansion.globalDepth;
  }

  /** Depth counts from the first visible time level (years are 1 when the root is hidden). */
  setTimeDepth(depth: number): void {
    this.options.store.getState().setTimeDepth(TIME_AXIS_ID, depth + this.firstVisibleTimeDepth);
  }

  /** The time depth as `setTimeDepth` takes it: 0 shows the first visible level only. */
  timeDepth(): number {
    const depth = this.options.store.getState().timeExpansion.globalDepth[TIME_AXIS_ID] ?? 0;
    const maxDepth = this.options.timeIndex.maxDepth - this.firstVisibleTimeDepth;
    return Math.max(0, Math.min(depth - this.firstVisibleTimeDepth, maxDepth));
  }

  /** Both axes; see the per-axis commands below. */
  expandAll(): void {
    this.expandAllRows();
    this.expandAllColumns();
  }

  collapseAll(): void {
    this.collapseAllRows();
    this.collapseAllColumns();
  }

  /** Every row attribute, clearing the row overrides (D4). Time is not touched. */
  expandAllRows(): void {
    this.options.store.getState().expandAllRows();
  }

  /** The All row and its measures only, clearing the row overrides (D4). */
  collapseAllRows(): void {
    this.options.store.getState().collapseAllRows();
  }

  /** Every time level, clearing the period overrides (D4). The rows are not touched. */
  expandAllColumns(): void {
    this.options.store.getState().expandAllColumns(TIME_AXIS_ID, this.options.timeIndex);
  }

  /** The first visible time level only (years), clearing the period overrides (D4). */
  collapseAllColumns(): void {
    this.setTimeDepth(0);
  }

  setScenario(scenarioId: string | undefined): void {
    this.options.store.getState().setScenario(scenarioId);
  }

  setShowTotals(show: boolean): void {
    this.options.store.getState().setShowTotals(show);
  }

  /** Orders sibling rows by their values' sort order (default) or by label. */
  setSort(sort: RowSort): void {
    this.options.store.getState().setSort(sort);
  }

  /**
   * The value pickers of the filter (§9.5): for every dimension on the rows, its main item and each
   * of its attributes, on the rows or not, with their values in sort order.
   */
  filterAttributes(): FilterAttributeOption[] {
    const seen = new Set<string>();
    const options: FilterAttributeOption[] = [];
    for (const axis of this.axes) {
      if (seen.has(axis.dimensionId)) {
        continue;
      }
      seen.add(axis.dimensionId);
      const dimension = axis.dimension;
      options.push({
        dimensionId: dimension.id,
        attributeId: dimension.mainItem.attributeId,
        name: dimension.mainItem.name,
        mainItem: true,
        values: inSortOrder(dimension.itemSortOrders, dimension.itemNames, (at) => ({
          id: dimension.itemIds[at] as string,
          code: dimension.itemCodes[at] as string,
          label: dimension.itemNames[at] as string,
        })),
      });
      for (const attribute of dimension.attributes) {
        options.push({
          dimensionId: dimension.id,
          attributeId: attribute.id,
          name: attribute.name,
          mainItem: false,
          values: inSortOrder(attribute.sortOrders, attribute.descriptions, (at) => ({
            id: attribute.valueIds[at] as string,
            code: attribute.codes[at] as string,
            label: attribute.descriptions[at] as string,
          })),
        });
      }
    }
    return options;
  }

  /** The current row filter, undefined when none is set. */
  filter(): AttributeRowFilter | undefined {
    return this.options.store.getState().filter;
  }

  /**
   * Keeps the rows whose label, or a descendant's, holds the text. Aggregates are unchanged (D6):
   * filters only choose which rows show.
   */
  setFilterText(text: string): void {
    this.options.store.getState().setFilterText(text);
  }

  /** Keeps the intersections whose main items have one of the values for this attribute. */
  setFilterValues(attributeId: string, valueIds: readonly string[] | undefined): void {
    this.options.store.getState().setFilterValues(attributeId, valueIds);
  }

  /** Removes the whole row filter. */
  clearFilters(): void {
    this.options.store.getState().clearFilter();
  }

  /**
   * Substring search over the values of the row attributes (§9.5), within the row filter, so every
   * match is a row the view can show.
   */
  search(text: string, limit = DEFAULT_SEARCH_LIMIT): AttributeSearchResult {
    const filter = this.options.store.getState().filter;
    const found = searchRowPaths(this.rowTuples(filter), this.axes, text, filter);
    return { matches: found.slice(0, limit), truncated: found.length > limit };
  }

  /** Expands every row above a search match and returns the index of its row (-1 if hidden). */
  reveal(path: readonly PathStep[]): number {
    this.options.store.getState().revealRow(path);
    const target = rowPathKey(path);
    return this.getViewModel().rows.findIndex((row) => row.kind === 'group' && row.key === target);
  }

  /** Removes the highlight of the last search match. */
  clearMatch(): void {
    this.options.interaction.getState().clearRevealed();
  }

  /**
   * Names a search match for the result list: its value's label, and the labels of the rows above
   * it, for example `{ name: 'Altos Computing', context: 'Turin' }`.
   */
  describeMatch(path: readonly PathStep[]): { name: string; context: string } {
    const labels = path.map((step, at) => this.labelOf(at, step));
    return { name: labels[labels.length - 1] ?? 'All', context: labels.slice(0, -1).join(' › ') };
  }

  /**
   * Goes to a search match (§9.5): reveals it, then asks the grid to scroll to its row and
   * highlight it, and with `focus` to move the keyboard there. False when the row cannot show.
   */
  goToMatch(path: readonly PathStep[], options: { focus: boolean }): boolean {
    const index = this.reveal(path);
    const row = this.getViewModel().rows[index];
    if (row === undefined) {
      return false;
    }
    this.options.interaction.getState().revealRow(row.key, options.focus);
    return true;
  }

  /**
   * Runs a grid keyboard command (tech spec §10.7) at the focused cell: moves the focus, or
   * expands or collapses a group row or a period and keeps the focus on the same logical row and
   * column. `pageSize` is the number of rows Page Up and Page Down move. Returns false when the
   * key should keep its browser behaviour: Tab past the first or last cell leaves the grid.
   */
  runGridCommand(command: GridCommand, pageSize = 1): boolean {
    const { interaction } = this.options;
    const focus = interaction.getState().focus;
    if (focus === undefined) {
      return false;
    }
    const model = this.getViewModel();
    const rowIndex = rowIndexOf(model.rows, focus.rowKey);
    const row = model.rows[rowIndex];
    if (row === undefined) {
      return false;
    }
    const inTree = focus.columnKey === TREE_COLUMN_KEY;
    const columnIndex = inTree ? -1 : columnIndexOf(model.columns, focus.columnKey);
    const column = model.columns[columnIndex];
    switch (command) {
      case 'toggleRow':
        if (row.kind === 'group' && row.hasChildren) {
          this.toggleRow(row.path);
        }
        return true;
      case 'right':
        if (inTree && row.kind === 'group' && row.hasChildren && !row.expanded) {
          this.toggleRow(row.path);
          return true;
        }
        break;
      case 'left':
        if (inTree && row.kind === 'group' && row.expanded) {
          this.toggleRow(row.path);
          return true;
        }
        break;
      case 'expandPeriod':
        if (column?.kind === 'period' && column.hasChildren) {
          this.togglePeriod(column.path);
          this.refocus(row, rowIndex, column, columnIndex);
        }
        return true;
      case 'collapsePeriod': {
        const target = column === undefined ? undefined : this.collapsiblePeriod(column);
        if (column !== undefined && target !== undefined) {
          this.togglePeriod(target);
          this.refocus(row, rowIndex, column, columnIndex);
        }
        return true;
      }
      case 'expandRow': {
        // Alt+↓ and Alt+↑ act from a value cell (tech spec §10.7); the tree column has → and ←.
        const group =
          row.kind === 'measure' && !inTree
            ? model.rows[rowIndexOf(model.rows, rowPathKey(row.path))]
            : undefined;
        if (group?.kind === 'group' && group.hasChildren && !group.expanded) {
          this.toggleRow(group.path);
          this.refocus(row, rowIndex, column, columnIndex);
        }
        return true;
      }
      case 'collapseRow': {
        if (row.kind === 'measure' && !inTree) {
          const ancestor = this.navigator
            .ancestorRows(model.rows, rowIndex)
            .map((index) => model.rows[index])
            .find((candidate) => candidate?.kind === 'group' && candidate.expanded);
          if (ancestor !== undefined) {
            this.toggleRow(ancestor.path);
            this.refocus(row, rowIndex, column, columnIndex);
          }
        }
        return true;
      }
      case 'extendUp':
      case 'extendDown':
      case 'extendLeft':
      case 'extendRight': {
        // The far end of the selection moves; the anchor stays where the selection began.
        const end = interaction.getState().selection?.focus ?? focus;
        const moved = this.navigator.move(model, end, EXTEND_MOVES[command], Math.max(1, pageSize));
        if (moved !== undefined && moved.columnKey !== TREE_COLUMN_KEY) {
          interaction.getState().extendSelection(moved);
        }
        return true;
      }
      default:
        break;
    }
    const next = this.navigator.move(model, focus, command, Math.max(1, pageSize));
    if (next === undefined) {
      return false;
    }
    if (next.rowKey !== focus.rowKey || next.columnKey !== focus.columnKey) {
      interaction.getState().focusCell(next);
    }
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.cancelPending();
    this.listeners.clear();
    this.cellRequestListeners.clear();
  }

  // --- Internals -----------------------------------------------------------------------------

  /**
   * The period Alt+← collapses from a column: a total column's own period, or the period a column
   * sits under, unless that is above the first visible level (the years cannot be collapsed).
   */
  private collapsiblePeriod(column: TimeColumn): NodePath | undefined {
    if (column.kind === 'total') {
      return column.path;
    }
    const { timeIndex } = this.options;
    const parent = timeIndex.parent[column.memberIndex] as number;
    if (parent < 0 || (timeIndex.depth[parent] as number) < this.firstVisibleTimeDepth) {
      return undefined;
    }
    return [
      {
        dimensionId: TIME_AXIS_ID,
        memberId: timeIndex.ids[parent] as string,
        depth: timeIndex.depth[parent] as number,
      },
    ];
  }

  /** After an expand or a collapse, moves the focus to the row and column it turned into. */
  private refocus(
    row: ProjectedRowOfPath,
    rowIndex: number,
    column: TimeColumn | undefined,
    columnIndex: number,
  ): void {
    const model = this.getViewModel();
    const nextRow = model.rows[this.navigator.relocateRow(model.rows, row, rowIndex)];
    if (nextRow === undefined) {
      this.options.interaction.getState().setFocus(undefined);
      return;
    }
    const nextColumn =
      column === undefined
        ? undefined
        : model.columns[this.navigator.relocateColumn(model.columns, column, columnIndex)];
    const address: CellAddress = {
      rowKey: nextRow.key,
      columnKey:
        nextRow.kind === 'measure' && nextColumn !== undefined ? nextColumn.key : TREE_COLUMN_KEY,
    };
    this.options.interaction.getState().focusCell(address);
  }

  /** The label of a step on the row attribute at `level`: the value's description or item name. */
  private labelOf(level: number, step: PathStep): string {
    const axis = this.axes[level];
    if (axis === undefined || axis.attributeId !== step.attributeId) {
      return step.valueId;
    }
    if (axis.attribute === undefined) {
      const at = axis.dimension.idToIndex.get(step.valueId);
      return at === undefined ? step.valueId : (axis.dimension.itemNames[at] as string);
    }
    const at = axis.attribute.valueIdToIndex.get(step.valueId);
    return at === undefined ? step.valueId : (axis.attribute.descriptions[at] as string);
  }

  /**
   * The row tuples for the chosen filter values. Only the values make tuples (§9.1); the text
   * chooses rows during projection, so typing in the filter never rebuilds them.
   */
  private rowTuples(filter: AttributeRowFilter | undefined): RowTuples {
    const values = filter?.values;
    if (this.tuples === undefined || this.tuples.values !== values) {
      const { cubes, dimensions } = this.options;
      this.tuples = {
        values,
        tuples: buildRowTuples(
          cubes,
          this.axes,
          dimensions,
          values === undefined ? undefined : { values },
        ),
      };
    }
    return this.tuples.tuples;
  }

  private cancelPending(): void {
    if (this.pendingViewport !== undefined) {
      this.scheduler.clearTimeout(this.pendingViewport);
      this.pendingViewport = undefined;
    }
  }

  private scheduleCellRequest(): void {
    if (this.disposed) {
      return;
    }
    this.cancelPending();
    this.pendingViewport = this.scheduler.setTimeout(() => {
      this.pendingViewport = undefined;
      this.emitCellRequest();
    }, VIEWPORT_DEBOUNCE_MS);
  }

  private emitCellRequest(): void {
    const { viewport } = this;
    if (viewport === undefined || this.disposed) {
      return;
    }
    const model = this.getViewModel();
    const request: AttributeCellRequest = {
      scenarioId: model.scenarioId,
      rows: model.rows.slice(
        Math.max(0, viewport.firstRow - OVERSCAN_ROWS),
        Math.max(0, viewport.lastRow + OVERSCAN_ROWS + 1),
      ),
      columns: model.columns.slice(
        Math.max(0, viewport.firstColumn - OVERSCAN_COLUMNS),
        Math.max(0, viewport.lastColumn + OVERSCAN_COLUMNS + 1),
      ),
    };
    this.cellRequestListeners.forEach((listener) => listener(request));
  }
}
