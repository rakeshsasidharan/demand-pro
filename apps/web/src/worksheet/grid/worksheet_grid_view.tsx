import type { NotEditableReason, NumberFormat } from '@demandpro/domain';
import type {
  DimensionIndex,
  MeasureRow,
  MemberRow,
  NodePath,
  TimeColumn,
} from '@demandpro/hierarchy';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { formatMeasureValue, userLocale } from '../../format/number_format';
import type { CellCache } from '../cell_cache';
import type { CellAddress, InteractionStore } from '../interaction_store';
import type { WorksheetController } from '../worksheet_controller';
import { WorksheetGrid, type GridCell, type GridLabels } from './worksheet_grid';
import { useStore } from 'zustand';

/** What the user is told for each reason the server gives for a read-only cell (tech spec §8.3). */
export const NOT_EDITABLE_REASONS: Readonly<Record<NotEditableReason, string>> = {
  read_only_measure: 'This measure is calculated and cannot be edited',
  level_not_editable: 'This measure cannot be edited at this level',
  not_spreadable: 'This value cannot be spread to the cells below',
};

export interface GridMeasure {
  readonly name: string;
  readonly numberFormat: NumberFormat;
}

export interface WorksheetGridViewProps {
  readonly controller: WorksheetController;
  readonly cache: CellCache;
  readonly interaction: InteractionStore;
  /** Every row dimension, by id (the same map the controller uses). */
  readonly dimensions: ReadonlyMap<string, DimensionIndex>;
  readonly dimensionNames: Readonly<Record<string, string>>;
  readonly rowDimensionIds: readonly string[];
  readonly timeIndex: DimensionIndex;
  readonly measures: ReadonlyMap<string, GridMeasure>;
  /** Periods that are fully closed (D13); their cells use the locked style. */
  readonly closedPeriodIds?: ReadonlySet<string>;
  /** The locale of the numbers; defaults to the browser's. */
  readonly locale?: string;
}

/**
 * Connects the grid to the worksheet controller and the cell cache: it subscribes to both, turns
 * cached values into display cells, and forwards the grid's interactions to the controller and
 * the interaction store. It makes no API calls; fetching stays in the cell cache.
 */
export function WorksheetGridView({
  controller,
  cache,
  interaction,
  dimensions,
  dimensionNames,
  rowDimensionIds,
  timeIndex,
  measures,
  closedPeriodIds,
  locale = userLocale(),
}: WorksheetGridViewProps) {
  const model = useSyncExternalStore(
    useCallback((listener) => controller.subscribe(listener), [controller]),
    () => controller.getViewModel(),
  );
  // The cache has no snapshot of its own; a counter that its notifications bump makes the grid
  // repaint when cells arrive or are dropped.
  const [cellsVersion, setCellsVersion] = useState(0);
  useSyncExternalStore(
    useCallback(
      (listener) =>
        cache.subscribe(() => {
          setCellsVersion((version) => version + 1);
          listener();
        }),
      [cache],
    ),
    () => cellsVersion,
  );
  const selected = useStore(interaction, (state) => state.focus);

  const labels = useMemo<GridLabels>(() => {
    const nameOf = (dimensionId: string, memberId: string): string => {
      const index = dimensions.get(dimensionId);
      const at = index?.idToIndex.get(memberId);
      return at === undefined || index === undefined ? memberId : (index.names[at] ?? memberId);
    };
    return {
      dimensionOrder: rowDimensionIds,
      memberName: (row: MemberRow) => nameOf(row.dimensionId, row.memberId),
      measureName: (measureId) => measures.get(measureId)?.name ?? measureId,
      dimensionName: (dimensionId) => dimensionNames[dimensionId] ?? dimensionId,
      pathName: (path: NodePath) =>
        path.map((node) => nameOf(node.dimensionId, node.memberId)).join(', '),
      periodName: (column: TimeColumn) => {
        const at = timeIndex.idToIndex.get(column.periodId);
        const name = at === undefined ? column.periodId : (timeIndex.names[at] ?? column.periodId);
        return column.kind === 'total' ? `${name} total` : name;
      },
      nonDimensionedHint: (ids) =>
        `Not broken down by ${ids.map((id) => dimensionNames[id] ?? id).join(', ')}`,
    };
  }, [dimensions, dimensionNames, rowDimensionIds, timeIndex, measures]);

  const isAggregatePath = useCallback(
    (path: NodePath): boolean =>
      path.some((node) => {
        const index = dimensions.get(node.dimensionId);
        const at = index?.idToIndex.get(node.memberId);
        return index !== undefined && at !== undefined && index.isLeaf[at] === 0;
      }),
    [dimensions],
  );

  const scenarioId = model.scenarioId;
  const slicers = model.slicers;
  const cellAt = useMemo(() => {
    // `cellsVersion` is a dependency on purpose: a new function makes the grid repaint whenever
    // the cache changed.
    void cellsVersion;
    return (row: MeasureRow, column: TimeColumn): GridCell | undefined => {
      if (scenarioId === undefined) {
        return undefined;
      }
      const cached = cache.getCell(scenarioId, slicers, row.path, row.measureId, column.periodId);
      const measure = measures.get(row.measureId);
      if (cached === undefined || measure === undefined) {
        return undefined;
      }
      return {
        text: formatMeasureValue(cached.value, measure.numberFormat, locale),
        isNull: cached.value === null,
        editable: cached.meta.editable,
        reason:
          cached.meta.reason === undefined ? undefined : NOT_EDITABLE_REASONS[cached.meta.reason],
        aggregate: column.kind === 'total' || column.hasChildren || isAggregatePath(row.path),
        locked: closedPeriodIds?.has(column.periodId) ?? false,
        rejection: undefined,
      };
    };
  }, [
    cache,
    cellsVersion,
    closedPeriodIds,
    isAggregatePath,
    locale,
    measures,
    scenarioId,
    slicers,
  ]);

  return (
    <WorksheetGrid
      model={model}
      labels={labels}
      cellAt={cellAt}
      selected={selected}
      onViewportChange={(viewport) => controller.setViewport(viewport)}
      onToggleMember={(path) => controller.toggleMember(path)}
      onTogglePeriod={(path) => controller.togglePeriod(path)}
      onSelectCell={(cell: CellAddress) => interaction.getState().selectCell(cell)}
    />
  );
}
