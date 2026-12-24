export interface PickerFooterProps {
  /** Matches rendered in the list. */
  readonly shown: number;
  /** Every match. */
  readonly total: number;
  /** True when the user has typed a query. */
  readonly searching: boolean;
}

/** The last line of a member picker: no member matches, or how many matches are not shown. */
export function PickerFooter({ shown, total, searching }: PickerFooterProps) {
  if (total === 0 && searching) {
    return <p className="px-3 py-2 text-xs text-muted-foreground">No members match.</p>;
  }
  if (shown >= total) {
    return null;
  }
  return (
    <p className="px-3 py-2 text-xs text-muted-foreground">
      Showing {shown.toLocaleString('en-US')} of {total.toLocaleString('en-US')} members. Type to
      narrow the list.
    </p>
  );
}
