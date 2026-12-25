/** One audit row of an edit or hold: the row the delta carries and the history reads. */
export interface EditAuditRow {
  readonly measureId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly oldAggregate: number | null;
  readonly newAggregate: number | null;
  readonly method: string;
  readonly factor: number | null;
  readonly leafCount: number;
  /** Held leaves in scope that were left alone (D23). */
  readonly heldCount: number;
  readonly reasonCode: string | null;
  readonly note: string | null;
}
