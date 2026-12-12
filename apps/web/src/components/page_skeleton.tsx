import { Skeleton } from '@/components/ui/skeleton';

/** A placeholder while metadata loads (tech spec §10.5). Announced to screen readers as busy. */
export function PageSkeleton({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" aria-busy="true" aria-live="polite" className="grid max-w-xl gap-3">
      <span className="sr-only">{label}…</span>
      <Skeleton className="h-6 w-2/5" aria-hidden="true" />
      <Skeleton className="h-4" aria-hidden="true" />
      <Skeleton className="h-4" aria-hidden="true" />
      <Skeleton className="h-4 w-3/5" aria-hidden="true" />
    </div>
  );
}
