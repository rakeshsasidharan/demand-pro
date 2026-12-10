import type { HeaderBand, NodePath, ProjectedRow, TimeColumn } from '@demandpro/hierarchy';

/**
 * Everything a grid adapter needs to draw the worksheet (tech spec §10.2, §10.8). It holds
 * structure only: rows, columns and header bands. Cell values come from the cell cache (#22),
 * and the adapter never calls the API or applies business rules.
 */
export interface WorksheetViewModel {
  readonly worksheetId: string;
  readonly scenarioId: string | undefined;
  /** Visible rows in display order: member rows and measure rows. */
  readonly rows: readonly ProjectedRow[];
  /** Visible time columns, left to right. */
  readonly columns: readonly TimeColumn[];
  /** Header bands over the columns, outermost first. */
  readonly bands: readonly HeaderBand[];
  readonly showTotals: boolean;
  /** Slicer dimension id → member id. */
  readonly slicers: Readonly<Record<string, string>>;
  /** True when a filter hides rows (the toolbar shows a banner). */
  readonly filtered: boolean;
}

/** The part of the grid the user can see, in row and column indexes (inclusive). */
export interface Viewport {
  readonly firstRow: number;
  readonly lastRow: number;
  readonly firstColumn: number;
  readonly lastColumn: number;
}

/** The cells to fetch for a viewport, after overscan. Ranges are clamped to the view model. */
export interface CellRequest {
  readonly scenarioId: string | undefined;
  readonly rows: readonly ProjectedRow[];
  readonly columns: readonly TimeColumn[];
}

export type { NodePath };
