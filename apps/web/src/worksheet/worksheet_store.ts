import {
  collapseAll,
  expandAll,
  reveal,
  setGlobalDepth,
  toggle,
  type DimensionIndex,
  type MemberFilter,
  type MemberSort,
  type NodePath,
} from '@demandpro/hierarchy';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { ViewStateStorage } from './storage';
import { viewStateKey } from './storage';
import { parseViewState, serializeViewState, type WorksheetViewState } from './view_state';

export interface WorksheetActions {
  setScenario(scenarioId: string | undefined): void;
  /** `memberId` undefined clears the slicer. */
  setSlicer(dimensionId: string, memberId: string | undefined): void;
  toggleRow(path: NodePath): void;
  toggleColumn(path: NodePath): void;
  /** D4: sets the default depth and clears that dimension's overrides. */
  setRowDepth(dimensionId: string, depth: number): void;
  setTimeDepth(timeAxisId: string, depth: number): void;
  expandAllRows(
    indexes: ReadonlyMap<string, DimensionIndex>,
    dimensionIds?: readonly string[],
  ): void;
  collapseAllRows(dimensionIds?: readonly string[]): void;
  expandAllColumns(timeAxisId: string, timeIndex: DimensionIndex): void;
  collapseAllColumns(timeAxisId: string): void;
  /** Expands every ancestor of the path so its row is visible. */
  revealRow(path: NodePath, indexes: ReadonlyMap<string, DimensionIndex>): void;
  /** `undefined` removes the filter of the dimension. */
  setFilter(dimensionId: string, filter: MemberFilter | undefined): void;
  /** Removes the filters of every dimension. */
  clearFilters(): void;
  /** `undefined` restores the dimension's own order. */
  setSort(dimensionId: string, sort: MemberSort | undefined): void;
  setShowTotals(show: boolean): void;
  /** Back to the worksheet's default view. */
  reset(): void;
}

export type WorksheetState = WorksheetViewState & WorksheetActions;
export type WorksheetStore = StoreApi<WorksheetState>;

export interface WorksheetStoreOptions {
  readonly worksheetId: string;
  /** The worksheet's default view; used when nothing valid is stored. */
  readonly defaults: WorksheetViewState;
  /** Where the view state is saved. Without it nothing is persisted. */
  readonly storage?: ViewStateStorage | undefined;
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

function viewOf(state: WorksheetState): WorksheetViewState {
  return {
    scenarioId: state.scenarioId,
    rowExpansion: state.rowExpansion,
    timeExpansion: state.timeExpansion,
    slicers: state.slicers,
    filters: state.filters,
    sort: state.sort,
    showTotals: state.showTotals,
  };
}

/**
 * The persisted view state of one worksheet (tech spec §10.1, D8). The store is restored from
 * storage when it is created and written back after every change; a storage that is missing,
 * full, blocked or corrupted never breaks the worksheet, it only stops persistence.
 */
export function createWorksheetStore(options: WorksheetStoreOptions): WorksheetStore {
  const { worksheetId, defaults, storage } = options;
  const key = viewStateKey(worksheetId);

  let restored = defaults;
  try {
    restored = parseViewState(storage?.getItem(key) ?? null, defaults);
  } catch {
    restored = defaults;
  }

  const store = createStore<WorksheetState>()((set) => ({
    ...restored,
    setScenario: (scenarioId) => set({ scenarioId }),
    setSlicer: (dimensionId, memberId) =>
      set((state) => ({
        slicers:
          memberId === undefined
            ? without(state.slicers, dimensionId)
            : { ...state.slicers, [dimensionId]: memberId },
      })),
    toggleRow: (path) => set((state) => ({ rowExpansion: toggle(state.rowExpansion, path) })),
    toggleColumn: (path) => set((state) => ({ timeExpansion: toggle(state.timeExpansion, path) })),
    setRowDepth: (dimensionId, depth) =>
      set((state) => ({ rowExpansion: setGlobalDepth(state.rowExpansion, dimensionId, depth) })),
    setTimeDepth: (timeAxisId, depth) =>
      set((state) => ({ timeExpansion: setGlobalDepth(state.timeExpansion, timeAxisId, depth) })),
    expandAllRows: (indexes, dimensionIds) =>
      set((state) => ({ rowExpansion: expandAll(state.rowExpansion, indexes, dimensionIds) })),
    collapseAllRows: (dimensionIds) =>
      set((state) => ({ rowExpansion: collapseAll(state.rowExpansion, dimensionIds) })),
    expandAllColumns: (timeAxisId, timeIndex) =>
      set((state) => ({
        timeExpansion: expandAll(state.timeExpansion, new Map([[timeAxisId, timeIndex]])),
      })),
    collapseAllColumns: (timeAxisId) =>
      set((state) => ({ timeExpansion: collapseAll(state.timeExpansion, [timeAxisId]) })),
    revealRow: (path, indexes) =>
      set((state) => ({ rowExpansion: reveal(state.rowExpansion, path, indexes) })),
    setFilter: (dimensionId, filter) =>
      set((state) => ({
        filters:
          filter === undefined
            ? without(state.filters, dimensionId)
            : { ...state.filters, [dimensionId]: filter },
      })),
    clearFilters: () => set({ filters: {} }),
    setSort: (dimensionId, sort) =>
      set((state) => ({
        sort:
          sort === undefined
            ? without(state.sort, dimensionId)
            : { ...state.sort, [dimensionId]: sort },
      })),
    setShowTotals: (showTotals) => set({ showTotals }),
    reset: () => set(defaults),
  }));

  if (storage !== undefined) {
    let lastSaved = serializeViewState(viewOf(store.getState()));
    store.subscribe((state) => {
      const text = serializeViewState(viewOf(state));
      if (text === lastSaved) {
        return;
      }
      lastSaved = text;
      try {
        storage.setItem(key, text);
      } catch {
        // A full or blocked storage only costs persistence; the worksheet keeps working.
      }
    });
  }
  return store;
}
