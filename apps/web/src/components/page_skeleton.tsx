/** A placeholder while metadata loads (tech spec §10.5). Announced to screen readers as busy. */
export function PageSkeleton({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" aria-busy="true" aria-live="polite" className="skeleton">
      <span className="visually-hidden">{label}…</span>
      <div className="skeleton-line skeleton-title" aria-hidden="true" />
      <div className="skeleton-line" aria-hidden="true" />
      <div className="skeleton-line" aria-hidden="true" />
      <div className="skeleton-line skeleton-short" aria-hidden="true" />
    </div>
  );
}
