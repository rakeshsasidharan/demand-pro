import type { AttributeNotEditableReason, NumberFormat, PathStep } from '@demandpro/domain';
import type {
  AttributeDimensionIndex,
  DimensionIndex,
  MeasureRowOfPath,
  TimeColumn,
} from '@demandpro/hierarchy';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { DEFAULT_LOCALE, formatMeasureValue, userLocale } from '../../format/number_format';
import type { CachedCell, CellCache } from '../cell_cache';
import { TREE_COLUMN_KEY, type CellAddress, type InteractionStore } from '../interaction_store';
import type { AttributeWorksheetController } from '../attribute_worksheet_controller';
import {
  WorksheetGrid,
  type GridCell,
  type GridEditing,
  type GridLabels,
  type GridNotice,
} from './worksheet_grid';
import { addressKey, isAggregateRow, type CellEditor, type EditSessionState } from '../cell_editor';
import { useStore } from 'zustand';
import { toast } from 'sonner';
import { WorksheetStatusBar } from '../../components/worksheet_status_bar';
import { isMultiCell, rangeOf } from '../range';

/** What the user is told for each reason the server gives for a read-only cell (tech spec §8.3). */
export const NOT_EDITABLE_REASONS: Readonly<Record<AttributeNotEditableReason, string>> = {
  read_only_measure: 'This measure is calculated and cannot be edited',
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

/** The edit session of a grid without an editor: nothing pending, nothing rejected. */
const NO_SESSION: EditSessionState = {
  pending: {},
  rejections: {},
  confirmation: undefined,
  draftError: undefined,
  confirmAggregates: true,
};
const NO_SUBSCRIPTION = () => () => undefined;

function plural(count: number, singular: string): string {
  return `${count.toLocaleString('en-US')} ${singular}${count === 1 ? '' : 's'}`;
}

export interface GridMeasure {
  readonly name: string;
  readonly numberFormat: NumberFormat;
  /** The dimensions of the measure's cube; a row without a main item of each aggregates. */
  readonly dimensionIds: readonly string[];
}

export interface WorksheetGridViewProps {
  readonly controller: AttributeWorksheetController;
  readonly cache: CellCache;
  readonly interaction: InteractionStore;
  /** Opens editors and saves edits; without it the grid is read-only. */
  readonly editor?: CellEditor | undefined;
  /** Every standard dimension the worksheet uses, by id (the same map the controller uses). */
  readonly dimensions: ReadonlyMap<string, AttributeDimensionIndex>;
  readonly dimensionNames: Readonly<Record<string, string>>;
  readonly timeIndex: DimensionIndex;
  readonly measures: ReadonlyMap<string, GridMeasure>;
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
  editor,
  dimensions,
  dimensionNames,
  timeIndex,
  measures,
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
  const selection = useStore(interaction, (state) => state.selection);
  const revealed = useStore(interaction, (state) => state.revealed);
  const edit = useStore(interaction, (state) => state.edit);
  const session = useSyncExternalStore(
    useCallback(
      (listener) => (editor === undefined ? NO_SUBSCRIPTION() : editor.session.subscribe(listener)),
      [editor],
    ),
    () => editor?.session.getState() ?? NO_SESSION,
  );

  const rowAttributes = model.rowAttributes;
  const labels = useMemo<GridLabels>(() => {
    // The label of a value of any row attribute, by attribute id: its description, or the main
    // item's name for a main item step.
    const labelsByAttribute = new Map<string, (valueId: string) => string>();
    for (const dimension of dimensions.values()) {
      labelsByAttribute.set(dimension.mainItem.attributeId, (valueId) => {
        const at = dimension.idToIndex.get(valueId);
        return at === undefined ? valueId : (dimension.itemNames[at] ?? valueId);
      });
      for (const attribute of dimension.attributes) {
        labelsByAttribute.set(attribute.id, (valueId) => {
          const at = attribute.valueIdToIndex.get(valueId);
          return at === undefined ? valueId : (attribute.descriptions[at] ?? valueId);
        });
      }
    }
    const labelOf = (step: PathStep): string =>
      labelsByAttribute.get(step.attributeId)?.(step.valueId) ?? step.valueId;
    return {
      rowAttributes,
      measureName: (measureId) => measures.get(measureId)?.name ?? measureId,
      dimensionName: (dimensionId) => dimensionNames[dimensionId] ?? dimensionId,
      pathName: (path: readonly PathStep[]) =>
        path.length === 0 ? 'All' : path.map(labelOf).join(', '),
      periodName: (column: TimeColumn) => {
        const at = timeIndex.idToIndex.get(column.periodId);
        const name = at === undefined ? column.periodId : (timeIndex.names[at] ?? column.periodId);
        return column.kind === 'total' ? `${name} total` : name;
      },
      nonDimensionedHint: (ids) =>
        `Not broken down by ${ids.map((id) => dimensionNames[id] ?? id).join(', ')}`,
    };
  }, [dimensions, dimensionNames, rowAttributes, timeIndex, measures]);

  const isAggregate = useMemo(() => {
    const mainItems = new Map(
      [...dimensions.values()].map((dimension) => [dimension.id, dimension.mainItem.attributeId]),
    );
    return (row: MeasureRowOfPath): boolean =>
      isAggregateRow(row, measures.get(row.measureId)?.dimensionIds ?? [], mainItems);
  }, [dimensions, measures]);

  const scenarioId = model.scenarioId;
  // The periods the server reported as fully closed (D13). The set only grows until the cache is
  // cleared, so its size tells the display cells below when it changed.
  const closedPeriodIds = cache.closedPeriodIds;
  const closedCount = closedPeriodIds.size;
  // Display cells are reused until their cached cell is replaced, so a cache notification only
  // builds the cells that arrived (#127). The column key is part of the key because a period
  // total and its period share an entry but differ in style. Anything else a display cell
  // depends on starts a fresh cache.
  const displayCells = useMemo(() => {
    void measures;
    void locale;
    void closedCount;
    void isAggregate;
    return new DisplayCellCache();
  }, [measures, locale, closedCount, isAggregate]);
  const cellAt = useMemo(() => {
    // `cellsVersion` is a dependency on purpose: a new function makes the grid repaint whenever
    // the cache changed. Unchanged cells come back from `displayCells` as the same objects.
    void cellsVersion;
    const noEdits =
      Object.keys(session.pending).length === 0 && Object.keys(session.rejections).length === 0;
    return (row: MeasureRowOfPath, column: TimeColumn): GridCell | undefined => {
      if (scenarioId === undefined) {
        return undefined;
      }
      const cached = cache.getCell(scenarioId, row.path, row.measureId, column.periodId);
      const measure = measures.get(row.measureId);
      if (measure === undefined) {
        return undefined;
      }
      const aggregate = column.kind === 'total' || column.hasChildren || isAggregate(row);
      const locked = closedPeriodIds.has(column.periodId);
      const key = noEdits ? undefined : addressKey({ rowKey: row.key, columnKey: column.key });
      const pending = key === undefined ? undefined : session.pending[key];
      const rejection = key === undefined ? undefined : session.rejections[key];
      if (pending !== undefined || rejection !== undefined) {
        // The user's value stands in for the cell until the server has answered, even while the
        // cells the edit changed are being fetched again.
        const value = pending === undefined ? (cached?.value ?? null) : pending.value;
        return {
          text: formatMeasureValue(value, measure.numberFormat, locale),
          isNull: value === null,
          editable: cached?.meta.editable ?? true,
          reason:
            cached?.meta.reason === undefined
              ? undefined
              : NOT_EDITABLE_REASONS[cached.meta.reason],
          aggregate,
          locked,
          rejection: rejection?.message,
          pending: pending !== undefined,
        };
      }
      if (cached === undefined) {
        return undefined;
      }
      return displayCells.get(cached, column.key, () => ({
        text: formatMeasureValue(cached.value, measure.numberFormat, locale),
        isNull: cached.value === null,
        editable: cached.meta.editable,
        reason:
          cached.meta.reason === undefined ? undefined : NOT_EDITABLE_REASONS[cached.meta.reason],
        aggregate,
        locked,
        rejection: undefined,
        pending: false,
      }));
    };
  }, [
    cache,
    cellsVersion,
    closedPeriodIds,
    displayCells,
    isAggregate,
    locale,
    measures,
    scenarioId,
    session,
  ]);

  const measureOfRow = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const row of model.rows) {
      if (row.kind === 'measure') {
        byKey.set(row.key, row.measureId);
      }
    }
    return byKey;
  }, [model.rows]);

  const editing = useMemo<GridEditing | undefined>(() => {
    if (editor === undefined) {
      return undefined;
    }
    const format = (address: CellAddress, value: number | null): string => {
      const measure = measures.get(measureOfRow.get(address.rowKey) ?? '');
      return measure === undefined
        ? String(value)
        : formatMeasureValue(value, measure.numberFormat, locale);
    };
    let notice: GridNotice | undefined;
    const { confirmation } = session;
    if (confirmation !== undefined) {
      notice = {
        kind: 'confirm',
        cell: confirmation.cell,
        message: `Spread ${format(confirmation.cell, confirmation.value)} across ${plural(
          confirmation.leafCount,
          'leaf cell',
        )} in proportion to current values`,
        heldMessage:
          confirmation.heldCount === 0
            ? undefined
            : `${plural(confirmation.heldCount, 'held leaf cell')} keep${
                confirmation.heldCount === 1 ? 's' : ''
              } ${confirmation.heldCount === 1 ? 'its' : 'their'} value${
                confirmation.heldCount === 1 ? '' : 's'
              }.`,
        onApply: () => void editor.confirm(),
        onCancel: () => editor.decline(),
        onAskAgainChange: (ask) => editor.setConfirmAggregates(ask),
      };
    } else {
      const first = Object.entries(session.rejections)[0];
      if (first !== undefined) {
        const [rowKey = '', columnKey = ''] = first[0].split('\u0000');
        const cell = { rowKey, columnKey };
        const rejection = first[1];
        notice = {
          kind: 'rejection',
          cell,
          message: rejection.message,
          currentText:
            rejection.reason === 'conflict' && rejection.currentValue !== undefined
              ? format(cell, rejection.currentValue)
              : undefined,
          canRetry: rejection.reason === 'conflict' || rejection.reason === 'request_failed',
          onRetry: () => void editor.retry(cell),
          onDismiss: () => editor.dismiss(cell),
        };
      }
    }
    const draftError = session.draftError;
    return {
      cell: edit?.cell,
      draft: edit?.draft ?? '',
      selectAll: edit?.selectAll ?? false,
      error:
        draftError !== undefined &&
        edit !== undefined &&
        draftError.cell.rowKey === edit.cell.rowKey &&
        draftError.cell.columnKey === edit.cell.columnKey
          ? draftError.message
          : undefined,
      notice,
      onStart: (cell, typed) => {
        const { focus } = interaction.getState();
        if (focus?.rowKey !== cell.rowKey || focus.columnKey !== cell.columnKey) {
          interaction.getState().selectCell(cell);
        }
        editor.begin(cell, typed);
      },
      onDraftChange: (draft) => interaction.getState().updateDraft(draft),
      onCommit: (options) => void editor.commit(options),
      onCancel: () => editor.cancel(),
    };
  }, [editor, edit, session, interaction, measures, measureOfRow, locale]);

  const range = useMemo(() => rangeOf(model, selection), [model, selection]);
  const stats = useMemo(() => {
    // Recomputed when cells arrive or an edit is pending, which both change `cellAt`.
    void cellAt;
    return range !== undefined && isMultiCell(model, range) ? editor?.stats(selection) : undefined;
  }, [cellAt, editor, model, range, selection]);
  const measureRowCount = useMemo(
    () => model.rows.filter((row) => row.kind === 'measure').length,
    [model.rows],
  );

  const onCopy = useCallback(
    () => (editor === undefined ? undefined : editor.copy(interaction.getState().selection)),
    [editor, interaction],
  );
  const onPaste = useCallback(
    (anchor: CellAddress, text: string) => {
      if (editor === undefined) {
        return;
      }
      interaction.getState().selectCell(anchor);
      void editor.paste(anchor, text).then((summary) => {
        const closed =
          summary.closed === 0
            ? ''
            : `. ${plural(summary.closed, 'cell')} in closed periods ${
                summary.closed === 1 ? 'was' : 'were'
              } skipped`;
        const message = `${summary.applied} applied, ${summary.skipped} skipped, ${summary.rejected} rejected${closed}`;
        if (summary.rejected > 0) {
          toast.error(message);
        } else {
          toast.success(message);
        }
      });
    },
    [editor, interaction],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <WorksheetGrid
          model={model}
          labels={labels}
          cellAt={cellAt}
          selected={selected}
          selectedRange={range}
          revealed={revealed}
          onViewportChange={(viewport) => controller.setViewport(viewport)}
          onToggleRow={(path) => controller.toggleRow(path)}
          onTogglePeriod={(path) => controller.togglePeriod(path)}
          onSelectCell={(cell: CellAddress) => interaction.getState().selectCell(cell)}
          onExtendSelection={(cell: CellAddress) => interaction.getState().extendSelection(cell)}
          onCopy={editor === undefined ? undefined : onCopy}
          onPaste={editor === undefined ? undefined : onPaste}
          onFocusTreeCell={(rowKey) =>
            interaction.getState().focusCell({ rowKey, columnKey: TREE_COLUMN_KEY })
          }
          onCommand={(command, pageSize) => controller.runGridCommand(command, pageSize)}
          editing={editing}
          closedPeriodIds={closedPeriodIds}
        />
      </div>
      <WorksheetStatusBar
        rowCount={measureRowCount}
        stats={stats}
        saving={Object.keys(session.pending).length}
        failed={Object.keys(session.rejections).length}
        locale={locale}
      />
    </div>
  );
}
