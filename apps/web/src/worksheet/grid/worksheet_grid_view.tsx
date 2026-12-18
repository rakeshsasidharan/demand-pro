import type { NotEditableReason, NumberFormat } from '@demandpro/domain';
import type {
  DimensionIndex,
  MeasureRow,
  MemberRow,
  NodePath,
  TimeColumn,
} from '@demandpro/hierarchy';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { DEFAULT_LOCALE, formatMeasureValue, userLocale } from '../../format/number_format';
import type { CachedCell, CellCache } from '../cell_cache';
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

/**
 * Display cells by cached cell and column key. Cache entries are immutable (a new value is a new
 * entry), so a display cell stays valid until its entry is replaced, and entries the cache drops
 * are released with it.
 */
class DisplayCellCache {
  private readonly cells = new WeakMap<CachedCell, Map<string, GridCell>>();

  /** The display cell of `cached` in a column, built with `build` the first time. */
  get(cached: CachedCell, columnKey: string, build: () => GridCell): GridCell {
    let byColumn = this.cells.get(cached);
    if (byColumn === undefined) {
      byColumn = new Map();
      this.cells.set(cached, byColumn);
    }
    let cell = byColumn.get(columnKey);
    if (cell === undefined) {
      cell = build();
      byColumn.set(columnKey, cell);
    }
    return cell;
  }
}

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
  locale: localeProp,
}: WorksheetGridViewProps) {
  // The browser's locale is resolved once per mounted view: `userLocale` asks Intl which
  // locales it supports, which is too slow to repeat on every scroll frame (#127).
  const [browserLocale] = useState(() => (localeProp === undefined ? userLocale() : undefined));
  const locale = localeProp ?? browserLocale ?? DEFAULT_LOCALE;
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
  // Display cells are reused until their cached cell is replaced, so a cache notification only
  // builds the cells that arrived (#127). The column key is part of the key because a period
  // total and its period share an entry but differ in style. Anything else a display cell
  // depends on starts a fresh cache.
  const displayCells = useMemo(() => {
    void measures;
    void locale;
    void closedPeriodIds;
    void isAggregatePath;
    return new DisplayCellCache();
  }, [measures, locale, closedPeriodIds, isAggregatePath]);
  const cellAt = useMemo(() => {
    // `cellsVersion` is a dependency on purpose: a new function makes the grid repaint whenever
    // the cache changed. Unchanged cells come back from `displayCells` as the same objects.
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
      return displayCells.get(cached, column.key, () => ({
        text: formatMeasureValue(cached.value, measure.numberFormat, locale),
        isNull: cached.value === null,
        editable: cached.meta.editable,
        reason:
          cached.meta.reason === undefined ? undefined : NOT_EDITABLE_REASONS[cached.meta.reason],
        aggregate: column.kind === 'total' || column.hasChildren || isAggregatePath(row.path),
        locked: closedPeriodIds?.has(column.periodId) ?? false,
        rejection: undefined,
      }));
    };
  }, [
    cache,
    cellsVersion,
    closedPeriodIds,
    displayCells,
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
