import { useCallback, useSyncExternalStore, type ReactNode } from 'react';
import type { AttributeWorksheetViewModel } from '../worksheet/view_model';
import type { AttributeWorksheetController } from '../worksheet/attribute_worksheet_controller';
import { FilterBanner } from './filter_banner';
import { FilterEmpty } from './filter_empty';

export interface FilterStatusProps {
  readonly controller: AttributeWorksheetController;
  /** The grid. */
  readonly children: ReactNode;
}

/**
 * True when the filter leaves no row below All: no group row is shown under it, and All is not
 * merely collapsed over rows it still has.
 */
function isEmpty(model: AttributeWorksheetViewModel): boolean {
  const all = model.rows[0];
  if (all?.kind !== 'group') {
    return true;
  }
  if (model.rows.some((row) => row.kind === 'group' && row.level > 0)) {
    return false;
  }
  return !all.hasChildren || all.expanded;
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
  const empty = useSyncExternalStore(subscribe, () => isEmpty(controller.getViewModel()));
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
