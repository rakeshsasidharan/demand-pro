import type { CellAddress } from './interaction_store';
import type { CellMenuState } from './cell_editor';

/** What the cell context menu can ask for (UI spec §5.3). */
export type CellMenuAction =
  'edit_with_reason' | 'clear_override' | 'hold' | 'release_hold' | 'history' | 'copy' | 'paste';

/** What the grid needs to offer the context menu; the grid itself holds no action logic. */
export interface GridMenu {
  /** What the menu offers for a cell; called while the menu is open. */
  stateAt(cell: CellAddress): CellMenuState;
  /**
   * Runs the chosen action once the menu has closed and focus is back on the cell, so a dialog or
   * editor it opens keeps the keyboard. `origin` is the cell's element.
   */
  onAction(action: CellMenuAction, cell: CellAddress, origin: HTMLElement | null): void;
}
