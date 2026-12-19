import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

/** What the skeleton stands in for (UI spec §10.8): it has the shape of the page it replaces. */
export type PageSkeletonShape = 'text' | 'table' | 'cards' | 'form' | 'detail' | 'centered';

export interface PageSkeletonProps {
  /** Announced to screen readers: "Loading dimensions". */
  readonly label?: string;
  /**
   * `table`: header and a list card of rows. `cards`: header and a grid of cards. `form`: header
   * and two form cards. `detail`: header, an item list card and a table card. `centered`: the
   * sign-in card. `text` (default): a few lines of text, for small sections.
   */
  readonly shape?: PageSkeletonShape;
}

/** The title and description lines of a `PageHeader`. */
function HeaderSkeleton() {
  return (
    <div className="flex flex-col gap-2">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-4 w-80 max-w-full" />
    </div>
  );
}

/** A `Card` with a title line and `rows` content lines of `height`. */
function CardSkeleton({
  rows,
  height = 'h-10',
  className,
}: {
  rows: number;
  height?: string;
  className?: string;
}) {
  return (
    <Card className={className}>
      <CardHeader>
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-4 w-64 max-w-full" />
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {Array.from({ length: rows }, (_row, index) => (
          <Skeleton key={index} className={height} />
        ))}
      </CardContent>
    </Card>
  );
}

function Shape({ shape }: { shape: PageSkeletonShape }) {
  switch (shape) {
    case 'table':
      return (
        <>
          <HeaderSkeleton />
          <div className="flex flex-col gap-2">
            <Skeleton className="h-10" />
            {Array.from({ length: 5 }, (_row, index) => (
              <Skeleton key={index} className="h-10" />
            ))}
          </div>
        </>
      );
    case 'cards':
      return (
        <>
          <HeaderSkeleton />
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }, (_card, index) => (
              <Card key={index}>
                <CardHeader>
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-4 w-full" />
                </CardHeader>
              </Card>
            ))}
          </div>
        </>
      );
    case 'form':
      return (
        <>
          <HeaderSkeleton />
          <CardSkeleton rows={3} />
          <CardSkeleton rows={2} />
        </>
      );
    case 'detail':
      return (
        <>
          <HeaderSkeleton />
          <CardSkeleton rows={2} />
          <CardSkeleton rows={4} />
        </>
      );
    case 'centered':
      return (
        <div className="flex min-h-svh items-center justify-center p-4">
          <Card className="w-full max-w-sm">
            <CardHeader className="justify-items-center">
              <Skeleton className="size-8" />
              <Skeleton className="h-6 w-40" />
              <Skeleton className="h-4 w-56 max-w-full" />
            </CardHeader>
            <CardContent>
              <Skeleton className="h-9" />
            </CardContent>
          </Card>
        </div>
      );
    case 'text':
      return (
        <div className="grid max-w-xl gap-3">
          <Skeleton className="h-6 w-2/5" />
          <Skeleton className="h-4" />
          <Skeleton className="h-4" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      );
  }
}

/**
 * A placeholder while a page or section loads (UI spec §10.8, tech spec §10.5), shaped like what
 * it stands in for. Announced to screen readers as busy; the shapes are decorative.
 */
export function PageSkeleton({ label = 'Loading', shape = 'text' }: PageSkeletonProps) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      className={shape === 'text' ? undefined : 'flex flex-col gap-6'}
    >
      <span className="sr-only">{label}…</span>
      <div aria-hidden="true" className="contents">
        <Shape shape={shape} />
      </div>
    </div>
  );
}
