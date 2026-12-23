import type { Worksheet } from '@demandpro/domain';
import {
  TIME_AXIS_ID,
  buildIntersectionIndex,
  createColumnProjector,
  createRowProjector,
  pathKey,
  searchMembers,
  type CubeIntersections,
  type DimensionIndex,
  type IntersectionIndex,
  type NodePath,
  type ProjectionMeasure,
  type SearchResult,
} from '@demandpro/hierarchy';
import type { InteractionStore } from './interaction_store';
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
export class WorksheetController {
  private readonly projectRows = createRowProjector();
  private readonly projectColumns = createColumnProjector();
  private readonly scheduler: Scheduler;
  private readonly firstVisibleTimeDepth: number;
  private readonly listeners = new Set<Listener>();
  private readonly cellRequestListeners = new Set<(request: CellRequest) => void>();
  private readonly unsubscribe: () => void;
  private intersections: { key: string; index: IntersectionIndex } | undefined;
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
    const rows = this.projectRows({
      dimensions: options.dimensions,
      rowDimensionIds: worksheet.rowDimensionIds,
      intersections: this.intersectionIndex(state.slicers),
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
      slicers: state.slicers,
      filtered: Object.values(state.filters).some(
        (filter) =>
          (filter.text !== undefined && filter.text.trim() !== '') ||
          Object.keys(filter.attributes ?? {}).length > 0,
      ),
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

  /** Substring search over the row dimensions (§9.5), within the current slicers. */
  search(text: string, limit?: number): SearchResult {
    const { options } = this;
    return searchMembers({
      dimensions: options.dimensions,
      rowDimensionIds: options.worksheet.rowDimensionIds,
      intersections: this.intersectionIndex(options.store.getState().slicers),
      text,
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

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.cancelPending();
    this.listeners.clear();
    this.cellRequestListeners.clear();
  }

  // --- Internals -----------------------------------------------------------------------------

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
