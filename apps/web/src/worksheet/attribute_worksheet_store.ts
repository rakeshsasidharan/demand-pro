import type { PathStep, WorksheetRow } from '@demandpro/domain';
import {
  collapseAll,
  collapseAllRows,
  expandAll,
  expandAllRows,
  isAttributeFilterActive,
  revealRow,
  setGlobalDepth,
  setRowDepth,
  toggle,
  toggleRow,
  type AttributeRowFilter,
  type DimensionIndex,
  type NodePath,
  type RowSort,
} from '@demandpro/hierarchy';
import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  parseAttributeViewState,
  serializeAttributeViewState,
  type AttributeViewState,
} from './attribute_view_state';
import { attributeViewStateKey, type ViewStateStorage } from './storage';

export interface AttributeWorksheetActions {
  setScenario(scenarioId: string | undefined): void;
  /** Expands or collapses the row at a path (an override keyed by the path, §9.2). */
  toggleRow(path: readonly PathStep[]): void;
  toggleColumn(path: NodePath): void;
  /** D4: sets the row depth (0 shows All only) and clears the row overrides. */
  setRowDepth(depth: number): void;
  setTimeDepth(timeAxisId: string, depth: number): void;
  /** Every row attribute, clearing the row overrides (D4). */
  expandAllRows(): void;
  /** The All row only, clearing the row overrides (D4). */
  collapseAllRows(): void;
  expandAllColumns(timeAxisId: string, timeIndex: DimensionIndex): void;
  collapseAllColumns(timeAxisId: string): void;
  /** Expands every row above the path so its row is visible. */
  revealRow(path: readonly PathStep[]): void;
  /** Rows whose label, or a descendant's, holds the text; blank removes the text. */
  setFilterText(text: string): void;
  /** The chosen values of one attribute; `undefined` or an empty list removes that attribute. */
  setFilterValues(attributeId: string, valueIds: readonly string[] | undefined): void;
  /** Removes the whole row filter. */
  clearFilter(): void;
  setSort(sort: RowSort): void;
  setShowTotals(show: boolean): void;
  /** Back to the worksheet's default view. */
  reset(): void;
}

export type AttributeWorksheetState = AttributeViewState & AttributeWorksheetActions;
export type AttributeWorksheetStore = StoreApi<AttributeWorksheetState>;

export interface AttributeWorksheetStoreOptions {
  readonly worksheetId: string;
  /** The worksheet's row attributes, in nesting order; the saved state is keyed by them. */
  readonly rows: readonly WorksheetRow[];
  /** The worksheet's default view; used when nothing valid is stored. */
  readonly defaults: AttributeViewState;
  /** Where the view state is saved. Without it nothing is persisted. */
  readonly storage?: ViewStateStorage | undefined;
}

function viewOf(state: AttributeWorksheetState): AttributeViewState {
  return {
    scenarioId: state.scenarioId,
    rowExpansion: state.rowExpansion,
    timeExpansion: state.timeExpansion,
    filter: state.filter,
    sort: state.sort,
    showTotals: state.showTotals,
  };
}

/** The filter itself, or undefined when it no longer chooses anything. */
function activeOrNothing(filter: AttributeRowFilter): AttributeRowFilter | undefined {
  return isAttributeFilterActive(filter) ? filter : undefined;
}

/**
 * The persisted view state of one worksheet grouped by attributes (tech spec §10.1, D8). It is
 * restored from storage when it is created and written back after every change; a storage that
 * is missing, full, blocked or corrupted never breaks the worksheet, it only stops persistence.
 */
export function createAttributeWorksheetStore(
  options: AttributeWorksheetStoreOptions,
): AttributeWorksheetStore {
  const { worksheetId, rows, defaults, storage } = options;
  const key = attributeViewStateKey(worksheetId, rows);
  const rowCount = rows.length;

  let restored = defaults;
  try {
    restored = parseAttributeViewState(storage?.getItem(key) ?? null, defaults, rowCount);
  } catch {
    restored = defaults;
  }

  const store = createStore<AttributeWorksheetState>()((set) => ({
    ...restored,
    setScenario: (scenarioId) => set({ scenarioId }),
    toggleRow: (path) => set((state) => ({ rowExpansion: toggleRow(state.rowExpansion, path) })),
    toggleColumn: (path) => set((state) => ({ timeExpansion: toggle(state.timeExpansion, path) })),
    setRowDepth: (depth) => set({ rowExpansion: setRowDepth(depth, rowCount) }),
    setTimeDepth: (timeAxisId, depth) =>
      set((state) => ({ timeExpansion: setGlobalDepth(state.timeExpansion, timeAxisId, depth) })),
    expandAllRows: () => set({ rowExpansion: expandAllRows(rowCount) }),
    collapseAllRows: () => set({ rowExpansion: collapseAllRows() }),
    expandAllColumns: (timeAxisId, timeIndex) =>
      set((state) => ({
        timeExpansion: expandAll(state.timeExpansion, new Map([[timeAxisId, timeIndex]])),
      })),
    collapseAllColumns: (timeAxisId) =>
      set((state) => ({ timeExpansion: collapseAll(state.timeExpansion, [timeAxisId]) })),
    revealRow: (path) => set((state) => ({ rowExpansion: revealRow(state.rowExpansion, path) })),
    setFilterText: (text) =>
      set((state) => {
        const values = state.filter?.values;
        return {
          filter: activeOrNothing({
            ...(values === undefined ? {} : { values }),
            ...(text.trim() === '' ? {} : { text }),
          }),
        };
      }),
    setFilterValues: (attributeId, valueIds) =>
      set((state) => {
        const values = new Map(state.filter?.values ?? []);
        if (valueIds === undefined || valueIds.length === 0) {
          values.delete(attributeId);
        } else {
          values.set(attributeId, new Set(valueIds));
        }
        const text = state.filter?.text;
        return {
          filter: activeOrNothing({
            ...(text === undefined ? {} : { text }),
            ...(values.size === 0 ? {} : { values }),
          }),
        };
      }),
    clearFilter: () => set({ filter: undefined }),
    setSort: (sort) => set({ sort }),
    setShowTotals: (showTotals) => set({ showTotals }),
    reset: () => set(defaults),
  }));

  if (storage !== undefined) {
    let lastSaved = serializeAttributeViewState(viewOf(store.getState()));
    store.subscribe((state) => {
      const text = serializeAttributeViewState(viewOf(state));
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
