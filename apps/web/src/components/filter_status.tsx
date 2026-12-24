import { useCallback, useSyncExternalStore, type ReactNode } from 'react';
import type { WorksheetController } from '../worksheet/worksheet_controller';
import { FilterBanner } from './filter_banner';
import { FilterEmpty } from './filter_empty';

export interface FilterStatusProps {
  readonly controller: WorksheetController;
  /** The grid. */
  readonly children: ReactNode;
}

/**
 * The filter banner above the grid while rows are filtered (D6), and the empty state in place of
 * the grid when the filters leave no rows (tech spec §10.5). Both offer to clear the filters.
 */
export function FilterStatus({ controller, children }: FilterStatusProps) {
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener),
    [controller],
  );
  const filtered = useSyncExternalStore(subscribe, () => controller.getViewModel().filtered);
  const empty = useSyncExternalStore(subscribe, () => controller.getViewModel().rows.length === 0);
  const clear = () => controller.clearFilters();
  return (
    <>
      {filtered ? <FilterBanner onClear={clear} /> : null}
      <div className="min-h-0 flex-1 overflow-hidden rounded-md border">
        {filtered && empty ? <FilterEmpty onClear={clear} /> : children}
      </div>
    </>
  );
}
