import { createStore, type StoreApi } from 'zustand/vanilla';

/**
 * The column key of the frozen tree column. A focus address with this key is on a row's tree
 * cell (its member or measure label) rather than on a value cell.
 */
export const TREE_COLUMN_KEY = '#tree';

/** A cell of the grid: a row and a column, by their stable keys. */
export interface CellAddress {
  readonly rowKey: string;
  readonly columnKey: string;
}

/** A rectangular selection from its anchor to its far corner (both inclusive). */
export interface CellSelection {
  readonly anchor: CellAddress;
  readonly focus: CellAddress;
}

export interface CellEditState {
  readonly cell: CellAddress;
  /** What the user has typed so far. */
  readonly draft: string;
  /**
   * True when the editor opened on the cell's current value (Enter, F2, double-click), so the
   * text is selected and typing replaces it; false when a typed character opened it.
   */
  readonly selectAll: boolean;
}

/** A row the grid must scroll into view, for example the current search match (tech spec §9.5). */
export interface RowReveal {
  readonly rowKey: string;
  /** Move keyboard focus to the row as well; off while the user is still in the search box. */
  readonly focus: boolean;
  /** Bumped on every request, so asking for the same row again scrolls to it again. */
  readonly seq: number;
}

export interface InteractionState {
  readonly selection: CellSelection | undefined;
  /** The cell with keyboard focus; usually the selection's focus end. */
  readonly focus: CellAddress | undefined;
  readonly edit: CellEditState | undefined;
  /** The last row asked to be revealed; it stays highlighted until another is revealed. */
  readonly revealed: RowReveal | undefined;
  /**
   * Scrolls the grid to a row and highlights it; `focus` also moves the keyboard to the row's tree
   * cell, which clears the cell selection.
   */
  revealRow(rowKey: string, focus: boolean): void;
  /** Removes the highlight, for example when the search is cleared. */
  clearRevealed(): void;
  /** Selects a single cell and focuses it. Ends an edit in progress. */
  selectCell(cell: CellAddress): void;
  /** Extends the selection from its anchor to `cell` (shift+click, shift+arrow). */
  extendSelection(cell: CellAddress): void;
  setFocus(cell: CellAddress | undefined): void;
  /**
   * Moves the keyboard to a cell: a value cell is selected (as `selectCell`), the tree cell of a
   * row is focused with no cell selected. Ends an edit in progress.
   */
  focusCell(cell: CellAddress): void;
  clearSelection(): void;
  startEdit(cell: CellAddress, initialDraft: string, selectAll?: boolean): void;
  updateDraft(draft: string): void;
  /** Leaves editing; the caller decides whether the draft is committed. */
  endEdit(): void;
}

export type InteractionStore = StoreApi<InteractionState>;

/** Selection, focus and the edit in progress (tech spec §10.1). Never persisted. */
export function createInteractionStore(): InteractionStore {
  return createStore<InteractionState>()((set) => ({
    selection: undefined,
    focus: undefined,
    edit: undefined,
    revealed: undefined,
    revealRow: (rowKey, focus) =>
      set((state) => ({
        revealed: { rowKey, focus, seq: (state.revealed?.seq ?? 0) + 1 },
        ...(focus
          ? {
              focus: { rowKey, columnKey: TREE_COLUMN_KEY },
              selection: undefined,
              edit: undefined,
            }
          : {}),
      })),
    clearRevealed: () => set({ revealed: undefined }),
    selectCell: (cell) =>
      set({ selection: { anchor: cell, focus: cell }, focus: cell, edit: undefined }),
    extendSelection: (cell) =>
      set((state) => ({
        selection: { anchor: state.selection?.anchor ?? cell, focus: cell },
        focus: cell,
      })),
    setFocus: (focus) => set({ focus }),
    focusCell: (cell) =>
      set(
        cell.columnKey === TREE_COLUMN_KEY
          ? { selection: undefined, focus: cell, edit: undefined }
          : { selection: { anchor: cell, focus: cell }, focus: cell, edit: undefined },
      ),
    clearSelection: () => set({ selection: undefined, edit: undefined }),
    startEdit: (cell, initialDraft, selectAll = false) =>
      set({ edit: { cell, draft: initialDraft, selectAll } }),
    updateDraft: (draft) =>
      set((state) => (state.edit === undefined ? state : { edit: { ...state.edit, draft } })),
    endEdit: () => set({ edit: undefined }),
  }));
}
