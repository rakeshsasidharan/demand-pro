import type { Worksheet } from '@demandpro/domain';
import {
  TIME_AXIS_ID,
  buildIntersectionIndex,
  createColumnProjector,
  createRowProjector,
  isFilterActive,
  pathKey,
  searchMembers,
  type CubeIntersections,
  type DimensionIndex,
  type IntersectionIndex,
  type MemberFilter,
  type NodePath,
  type ProjectedRow,
  type ProjectionMeasure,
  type SearchResult,
  type TimeColumn,
} from '@demandpro/hierarchy';
import { TREE_COLUMN_KEY, type CellAddress, type InteractionStore } from './interaction_store';
import { GridNavigator, columnIndexOf, rowIndexOf, type GridCommand } from './keyboard_navigation';
import type { CellRequest, Viewport, WorksheetViewModel } from './view_model';
import type { WorksheetStore } from './worksheet_store';

/** Rows and columns fetched beyond the visible ones (tech spec §10.2). */
export const OVERSCAN_ROWS = 20;
export const OVERSCAN_COLUMNS = 5;
/** Viewport changes are coalesced for this long before cells are requested. */
export const VIEWPORT_DEBOUNCE_MS = 30;

export interface Scheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WorksheetControllerOptions {
  readonly worksheet: Worksheet;
  readonly store: WorksheetStore;
  readonly interaction: InteractionStore;
  /** Every row dimension, and the slicer dimensions, by id. */
  readonly dimensions: ReadonlyMap<string, DimensionIndex>;
  readonly timeIndex: DimensionIndex;
  /** The intersections of every cube the worksheet's measures use (D17). */
  readonly cubes: readonly CubeIntersections[];
  readonly measures: readonly ProjectionMeasure[];
  /** Level names per row dimension, indexed by level index. */
  readonly levelNames?: Readonly<Record<string, readonly string[]>>;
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

type Listener = () => void;

/**
 * The framework-free worksheet controller (tech spec §10.2). It turns the persisted view state
 * into a `WorksheetViewModel` with the projections of `packages/hierarchy`, applies hierarchy
 * commands to the store, and tells its owner which cells the viewport needs. It imports neither
 * React nor any grid library, so any grid adapter can drive it.
 */
/** The plain move each Shift+arrow command makes with the far end of the selection. */
const EXTEND_MOVES = {
  extendUp: 'up',
  extendDown: 'down',
  extendLeft: 'left',
  extendRight: 'right',
} as const satisfies Record<string, GridCommand>;

export class WorksheetController {
  private readonly projectRows = createRowProjector();
  private readonly projectColumns = createColumnProjector();
  private readonly scheduler: Scheduler;
  private readonly firstVisibleTimeDepth: number;
  private readonly listeners = new Set<Listener>();
  private readonly cellRequestListeners = new Set<(request: CellRequest) => void>();
  private readonly unsubscribe: () => void;
  private readonly navigator: GridNavigator;
  private intersections: { key: string; index: IntersectionIndex } | undefined;
  private slicers:
    | { input: Readonly<Record<string, string>>; known: Readonly<Record<string, string>> }
    | undefined;
  private viewModel: { source: unknown; model: WorksheetViewModel } | undefined;
  private viewport: Viewport | undefined;
  private pendingViewport: unknown;
  private disposed = false;

  constructor(private readonly options: WorksheetControllerOptions) {
    this.scheduler = options.scheduler ?? {
      setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
    };
    this.firstVisibleTimeDepth = options.firstVisibleTimeDepth ?? 1;
    this.navigator = new GridNavigator(options.dimensions);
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
  getViewModel(): WorksheetViewModel {
    const { options } = this;
    const state = options.store.getState();
    const source = [
      state.scenarioId,
      state.rowExpansion,
      state.timeExpansion,
      state.slicers,
      state.filters,
      state.sort,
      state.showTotals,
    ];
    const last = this.viewModel;
    if (last !== undefined && (last.source as unknown[]).every((value, i) => value === source[i])) {
      return last.model;
    }
    const worksheet = options.worksheet;
    const slicers = this.knownSlicers(state.slicers);
    const rows = this.projectRows({
      dimensions: options.dimensions,
      rowDimensionIds: worksheet.rowDimensionIds,
      intersections: this.intersectionIndex(slicers),
      expansion: state.rowExpansion,
      measures: options.measures,
      hideNonDimensionedMeasures: worksheet.hideNonDimensionedMeasures,
      filters: state.filters,
      sort: state.sort,
      ...(options.levelNames === undefined ? {} : { levelNames: options.levelNames }),
    });
    const { columns, bands } = this.projectColumns(options.timeIndex, state.timeExpansion, {
      showTotals: state.showTotals,
      horizon: worksheet.horizon,
      firstVisibleDepth: this.firstVisibleTimeDepth,
      ...(options.timeLevelNames === undefined ? {} : { levelNames: options.timeLevelNames }),
    });
    const model: WorksheetViewModel = {
      worksheetId: worksheet.id,
      scenarioId: state.scenarioId,
      rows,
      columns,
      bands,
      showTotals: state.showTotals,
      slicers,
      filtered: worksheet.rowDimensionIds.some((id) => isFilterActive(state.filters[id])),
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
  onCellRequest(listener: (request: CellRequest) => void): () => void {
    this.cellRequestListeners.add(listener);
    return () => void this.cellRequestListeners.delete(listener);
  }

  // --- Events from the grid adapter ----------------------------------------------------------

  /** The visible range changed (scrolling, resizing). Requests are debounced by 30 ms. */
  setViewport(viewport: Viewport): void {
    this.viewport = viewport;
    this.scheduleCellRequest();
  }

  toggleMember(path: NodePath): void {
    this.options.store.getState().toggleRow(path);
  }

  togglePeriod(path: NodePath): void {
    this.options.store.getState().toggleColumn(path);
  }

  // --- Toolbar and keyboard commands ---------------------------------------------------------

  /** D4: sets the dimension's default depth and clears that dimension's overrides. */
  setRowDepth(dimensionId: string, depth: number): void {
    this.options.store.getState().setRowDepth(dimensionId, depth);
  }

  /**
   * The deepest level a row dimension shows by default: 0 shows only the root. A depth past the
   * deepest level (after Expand all) reads as the deepest level.
   */
  rowDepth(dimensionId: string): number {
    const depth = this.options.store.getState().rowExpansion.globalDepth[dimensionId] ?? 0;
    const maxDepth = this.options.dimensions.get(dimensionId)?.maxDepth ?? 0;
    return Math.max(0, Math.min(depth, maxDepth));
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

  /** Every level of every row dimension, clearing their overrides (D4). Time is not touched. */
  expandAllRows(): void {
    const { store, worksheet, dimensions } = this.options;
    store.getState().expandAllRows(dimensions, worksheet.rowDimensionIds);
  }

  /** Every row dimension down to its root, clearing their overrides (D4). */
  collapseAllRows(): void {
    const { store, worksheet } = this.options;
    store.getState().collapseAllRows(worksheet.rowDimensionIds);
  }

  /** Every time level, clearing the period overrides (D4). The rows are not touched. */
  expandAllColumns(): void {
    const { store, timeIndex } = this.options;
    store.getState().expandAllColumns(TIME_AXIS_ID, timeIndex);
  }

  /**
   * The first visible time level only (years), clearing the period overrides (D4). The depth is
   * set to that level rather than to 0, so `timeDepth()` and the stored depth agree.
   */
  collapseAllColumns(): void {
    this.setTimeDepth(0);
  }

  setSlicer(dimensionId: string, memberId: string | undefined): void {
    this.options.store.getState().setSlicer(dimensionId, memberId);
  }

  setScenario(scenarioId: string | undefined): void {
    this.options.store.getState().setScenario(scenarioId);
  }

  setShowTotals(show: boolean): void {
    this.options.store.getState().setShowTotals(show);
  }

  /**
   * Filters the rows of one row dimension; `undefined` or a filter with no condition removes it.
   * Aggregates are unchanged (D6): filters only choose which rows show.
   */
  setFilter(dimensionId: string, filter: MemberFilter | undefined): void {
    this.options.store
      .getState()
      .setFilter(dimensionId, isFilterActive(filter) ? filter : undefined);
  }

  /** Removes every row filter. */
  clearFilters(): void {
    this.options.store.getState().clearFilters();
  }

  /**
   * Substring search over the row dimensions (§9.5), within the current slicers and filters, so
   * every match is a row the view can show.
   */
  search(text: string, limit?: number): SearchResult {
    const { options } = this;
    const state = options.store.getState();
    return searchMembers({
      dimensions: options.dimensions,
      rowDimensionIds: options.worksheet.rowDimensionIds,
      intersections: this.intersectionIndex(this.knownSlicers(state.slicers)),
      text,
      filters: state.filters,
      ...(limit === undefined ? {} : { limit }),
    });
  }

  /** Expands every ancestor of a search match and returns the index of its row (-1 if hidden). */
  reveal(path: NodePath): number {
    this.options.store.getState().revealRow(path, this.options.dimensions);
    const target = pathKey(path);
    return this.getViewModel().rows.findIndex(
      (row) => row.kind === 'member' && pathKey(row.path) === target,
    );
  }

  /** Removes the highlight of the last search match. */
  clearMatch(): void {
    this.options.interaction.getState().clearRevealed();
  }

  /**
   * Names a search match for the result list: the member's name, and where it sits, as the outer
   * members of the path followed by the member's ancestors below the root, for example
   * `{ name: 'Site X', context: 'Laptop A › East' }`.
   */
  describeMatch(path: NodePath): { name: string; context: string } {
    const parts: string[] = [];
    let name = '';
    path.forEach((node, i) => {
      const index = this.options.dimensions.get(node.dimensionId);
      const at = index?.idToIndex.get(node.memberId);
      if (index === undefined || at === undefined) {
        if (i < path.length - 1) parts.push(node.memberId);
        else name = node.memberId;
        return;
      }
      if (i < path.length - 1) {
        parts.push(index.names[at] as string);
        return;
      }
      name = index.names[at] as string;
      const ancestors: number[] = [];
      for (let parent = index.parent[at] as number; parent !== -1;) {
        ancestors.unshift(parent);
        parent = index.parent[parent] as number;
      }
      // The single root "All" is not a place worth naming.
      if (index.roots.length === 1) ancestors.shift();
      parts.push(...ancestors.map((ancestor) => index.names[ancestor] as string));
    });
    return { name, context: parts.join(' › ') };
  }

  /**
   * Goes to a search match (§9.5): reveals it, then asks the grid to scroll to its row and
   * highlight it, and with `focus` to move the keyboard there. False when the row cannot show.
   */
  goToMatch(path: NodePath, options: { focus: boolean }): boolean {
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
   * expands or collapses a member or a period and keeps the focus on the same logical row and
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
      case 'toggleMember':
        if (row.kind === 'member' && row.hasChildren) {
          this.toggleMember(row.path);
        }
        return true;
      case 'right':
        if (inTree && row.kind === 'member' && row.hasChildren && !row.expanded) {
          this.toggleMember(row.path);
          return true;
        }
        break;
      case 'left':
        if (inTree && row.kind === 'member' && row.expanded) {
          this.toggleMember(row.path);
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
      case 'expandMember': {
        // Alt+↓ and Alt+↑ act from a value cell (tech spec §10.7); the tree column has → and ←.
        const member =
          row.kind === 'measure' && !inTree
            ? model.rows[rowIndexOf(model.rows, pathKey(row.path))]
            : undefined;
        if (member?.kind === 'member' && member.hasChildren && !member.expanded) {
          this.toggleMember(member.path);
          this.refocus(row, rowIndex, column, columnIndex);
        }
        return true;
      }
      case 'collapseMember': {
        if (row.kind === 'measure' && !inTree) {
          const ancestor = this.navigator
            .ancestorRows(model.rows, rowIndex)
            .map((index) => model.rows[index])
            .find((candidate) => candidate?.kind === 'member' && candidate.expanded);
          if (ancestor !== undefined) {
            this.toggleMember(ancestor.path);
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
   * The slicers without members that are no longer in their dimension: a saved member that was
   * deleted reads as All (D10) instead of breaking the worksheet. Same input, same object.
   */
  private knownSlicers(
    slicers: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> {
    if (this.slicers?.input === slicers) {
      return this.slicers.known;
    }
    const entries = Object.entries(slicers);
    const kept = entries.filter(
      ([dimensionId, memberId]) =>
        this.options.dimensions.get(dimensionId)?.idToIndex.has(memberId) === true,
    );
    const known = kept.length === entries.length ? slicers : Object.fromEntries(kept);
    this.slicers = { input: slicers, known };
    return known;
  }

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
    row: ProjectedRow,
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

  private intersectionIndex(slicers: Readonly<Record<string, string>>): IntersectionIndex {
    const key = JSON.stringify(Object.entries(slicers).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (this.intersections?.key !== key) {
      this.intersections = {
        key,
        index: buildIntersectionIndex({
          cubes: this.options.cubes,
          dimensions: this.options.dimensions,
          rowDimensionIds: this.options.worksheet.rowDimensionIds,
          slicers,
        }),
      };
    }
    return this.intersections.index;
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
    const request: CellRequest = {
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
