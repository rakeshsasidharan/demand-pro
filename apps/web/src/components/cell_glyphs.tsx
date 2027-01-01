import { Pin, TriangleRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { Coverage } from '../worksheet/cell_flags';

/**
 * The override marker (UI spec §4.4): a 6 px triangle in the top-right corner of a cell, filled
 * when every leaf is overridden and outlined when only some are. It is decoration: the cell's
 * accessible name and tooltip carry the meaning.
 */
export function OverrideGlyph({
  coverage,
  className,
}: {
  coverage: Exclude<Coverage, 'none'>;
  className?: string;
}) {
  return (
    <TriangleRight
      aria-hidden="true"
      data-glyph="override"
      data-coverage={coverage}
      strokeWidth={3}
      className={cn(
        'size-1.5 -rotate-90 text-cell-override',
        coverage === 'all' ? 'fill-current' : 'fill-none',
        className,
      )}
    />
  );
}

/** The hold marker: a `Pin` in the top-left corner, filled for every leaf and outlined for some. */
export function HoldGlyph({
  coverage,
  className,
}: {
  coverage: Exclude<Coverage, 'none'>;
  className?: string;
}) {
  return (
    <Pin
      aria-hidden="true"
      data-glyph="hold"
      data-coverage={coverage}
      className={cn(
        'size-2 text-cell-hold',
        coverage === 'all' ? 'fill-current' : 'fill-none',
        className,
      )}
    />
  );
}
