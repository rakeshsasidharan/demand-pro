import type { RangeStats } from '../worksheet/range_stats';

export interface WorksheetStatusBarProps {
  /** Rows of the current view that hold values. */
  readonly rowCount: number;
  /** The selection's counts, or undefined while no cell is selected. */
  readonly stats: RangeStats | undefined;
  /** Edits sent and not answered yet. */
  readonly saving: number;
  /** Edits the server refused or that could not be sent. */
  readonly failed: number;
  readonly locale: string;
}

/**
 * The status bar under the grid (UI spec §4.1): row count, the sum and count of the selected
 * cells, and the save state. The sum is that of the numbers in the selection; empty cells are
 * not counted. While some selected cells are still loading the sum says so.
 */
export function WorksheetStatusBar({
  rowCount,
  stats,
  saving,
  failed,
  locale,
}: WorksheetStatusBarProps) {
  const whole = new Intl.NumberFormat(locale);
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  return (
    <div
      data-testid="worksheet-status-bar"
      className="flex h-7 shrink-0 items-center gap-2 border-t px-3 text-xs text-muted-foreground"
    >
      <span>
        {whole.format(rowCount)} {rowCount === 1 ? 'row' : 'rows'}
      </span>
      {stats !== undefined && stats.cells > 1 ? (
        <>
          <span aria-hidden="true">·</span>
          <span>{`Σ ${decimal.format(stats.sum)}${stats.loading ? ' (loading)' : ''}`}</span>
          <span aria-hidden="true">·</span>
          <span>{`count ${whole.format(stats.numeric)}`}</span>
        </>
      ) : null}
      <span className="ml-auto flex items-center gap-2">
        {failed > 0 ? (
          <span className="text-destructive">{`${whole.format(failed)} failed`}</span>
        ) : saving > 0 ? (
          <span>Saving…</span>
        ) : (
          <span>Saved</span>
        )}
      </span>
    </div>
  );
}
