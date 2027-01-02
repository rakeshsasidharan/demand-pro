import {
  decodeIntersections,
  type AttributeIntersectionsResponse,
  type AttributeMembersPayload,
  type AttributeModelResponse,
  type AttributeWorksheet,
  type MembersResponse,
} from '@demandpro/domain';
import {
  buildAttributeDimensionIndex,
  buildDimensionIndex,
  type AttributeDimensionIndex,
  type AttributeProjectionMeasure,
  type DimensionIndex,
  type TupleCube,
} from '@demandpro/hierarchy';
import { defaultAttributeViewState } from './attribute_view_state';
import { AttributeWorksheetController } from './attribute_worksheet_controller';
import {
  createAttributeWorksheetStore,
  type AttributeWorksheetStore,
} from './attribute_worksheet_store';
import { CellCache, connectCellCache, weightedDependants, type CellFetcher } from './cell_cache';
import { CellEditor, isAggregateRow, type CellEditApi } from './cell_editor';
import { createInteractionStore, type InteractionStore } from './interaction_store';
import { userLocale } from '../format/number_format';
import type { ViewStateStorage } from './storage';
import type { GridMeasure } from './grid/worksheet_grid_view';

/** The fixed levels of the time dimension (D3), outermost first. */
export const TIME_LEVEL_NAMES: readonly string[] = ['Year', 'Quarter', 'Month', 'Week'];

export interface WorksheetRuntimeInput {
  readonly worksheet: AttributeWorksheet;
  readonly model: AttributeModelResponse;
  /** The main items of every standard dimension the worksheet's rows or cubes use, by id. */
  readonly members: ReadonlyMap<string, AttributeMembersPayload>;
  /** The members of the time dimension. */
  readonly time: MembersResponse;
  /** The intersections of every cube the worksheet's measures belong to, by cube id. */
  readonly intersections: ReadonlyMap<string, AttributeIntersectionsResponse>;
  readonly fetcher: CellFetcher;
  readonly storage: ViewStateStorage | undefined;
  /** Saves edits. Without it the worksheet is read-only: no cell opens an editor. */
  readonly editApi?: CellEditApi;
  /** The locale of the numbers typed into cells; defaults to the browser's. */
  readonly locale?: string;
  readonly onCellError?: (error: unknown) => void;
}

/** One choice of a depth selector: the deepest level shown, and its name. */
export interface DepthOption {
  readonly depth: number;
  readonly label: string;
}

export interface ScenarioOption {
  readonly id: string;
  readonly name: string;
}

/** The choices the worksheet toolbar offers beside the controller's own (tech spec §10.5). */
export interface WorksheetToolbarOptions {
  /** Depths as `AttributeWorksheetController.setTimeDepth` takes them: 0 is the first visible level. */
  readonly timeDepths: readonly DepthOption[];
  /** The active scenarios; the selector shows only when there is more than one (D7). */
  readonly scenarios: readonly ScenarioOption[];
  /** Dimension id → name, for the filter's tabs. */
  readonly dimensionNames: Readonly<Record<string, string>>;
}

/** Everything the grid view needs, built once the worksheet's data has loaded. */
export interface WorksheetRuntime {
  readonly controller: AttributeWorksheetController;
  readonly cache: CellCache;
  readonly interaction: InteractionStore;
  /** Undefined when the runtime was built without `editApi`. */
  readonly editor: CellEditor | undefined;
  readonly store: AttributeWorksheetStore;
  readonly dimensions: ReadonlyMap<string, AttributeDimensionIndex>;
  readonly timeIndex: DimensionIndex;
  readonly dimensionNames: Readonly<Record<string, string>>;
  readonly measures: ReadonlyMap<string, GridMeasure>;
  readonly toolbar: WorksheetToolbarOptions;
  dispose(): void;
}

/** The standard dimensions, cubes and time dimension a worksheet needs data for, in a stable order. */
export function worksheetDataNeeds(
  worksheet: AttributeWorksheet,
  model: AttributeModelResponse,
): { dimensionIds: string[]; cubeIds: string[]; timeId: string | undefined } {
  const time = model.dimensions.find((dimension) => dimension.kind === 'time');
  const measures = model.measures.filter((measure) => worksheet.measureIds.includes(measure.id));
  const cubeIds = [...new Set(measures.map((measure) => measure.cubeId))];
  const cubes = model.cubes.filter((cube) => cubeIds.includes(cube.id));
  const dimensionIds = new Set<string>([
    ...worksheet.rows.map((row) => row.dimensionId),
    ...cubes.flatMap((cube) => cube.dimensionIds),
  ]);
  if (time !== undefined) {
    dimensionIds.delete(time.id);
  }
  return { dimensionIds: [...dimensionIds], cubeIds, timeId: time?.id };
}

/**
 * Time levels above the first visible one: 1 when the tree has a synthetic root "All" (level 0),
 * 0 when the years are the roots, as the attribute model sends them.
 */
export function firstVisibleTimeDepth(timeIndex: DimensionIndex): number {
  const root = timeIndex.roots[0];
  return root !== undefined && timeIndex.levelIndex[root] === 0 ? 1 : 0;
}

/** The time depth choices: the first visible level, then each level below it. */
export function timeDepthOptions(timeIndex: DimensionIndex): DepthOption[] {
  const first = firstVisibleTimeDepth(timeIndex);
  const options: DepthOption[] = [];
  for (let depth = 0; depth <= timeIndex.maxDepth - first; depth++) {
    options.push({ depth, label: TIME_LEVEL_NAMES[depth] ?? `Level ${String(depth + 1)}` });
  }
  return options;
}

/**
 * Builds the controller, cell cache and stores for a loaded worksheet. This function has no
 * side effects beyond the objects it returns; fetching happens in the cache, through `fetcher`.
 */
export function createWorksheetRuntime(input: WorksheetRuntimeInput): WorksheetRuntime {
  const { worksheet, model } = input;
  const dimensions = new Map<string, AttributeDimensionIndex>();
  for (const [dimensionId, payload] of input.members) {
    dimensions.set(dimensionId, buildAttributeDimensionIndex(payload));
  }
  const timeIndex = buildDimensionIndex(input.time.members);
  const firstVisible = firstVisibleTimeDepth(timeIndex);

  const worksheetMeasures = model.measures
    .filter((measure) => worksheet.measureIds.includes(measure.id))
    .sort((a, b) => a.displayOrder - b.displayOrder);
  const cubeDimensions = new Map(model.cubes.map((cube) => [cube.id, cube.dimensionIds]));
  const measures: AttributeProjectionMeasure[] = worksheetMeasures.map((measure) => ({
    id: measure.id,
    displayOrder: measure.displayOrder,
    dimensionIds: cubeDimensions.get(measure.cubeId) ?? [],
  }));
  const measureDimensions = new Map(measures.map((measure) => [measure.id, measure.dimensionIds]));
  const cubes: TupleCube[] = [];
  for (const response of input.intersections.values()) {
    cubes.push({
      dimensionIds: response.dimensionIds,
      positions: decodeIntersections(response.intersections),
    });
  }

  const store = createAttributeWorksheetStore({
    worksheetId: worksheet.id,
    rows: worksheet.rows,
    defaults: defaultAttributeViewState(worksheet.defaultView, firstVisible),
    storage: input.storage,
  });
  const active = model.scenarios.filter((scenario) => scenario.status === 'active');
  const chosen = store.getState().scenarioId;
  if (chosen === undefined || !active.some((scenario) => scenario.id === chosen)) {
    const fallback = active.find((scenario) => scenario.isDefault) ?? active[0];
    store.getState().setScenario(fallback?.id);
  }

  const interaction = createInteractionStore();
  const controller = new AttributeWorksheetController({
    worksheet,
    store,
    interaction,
    dimensions,
    timeIndex,
    cubes,
    measures,
    timeLevelNames: TIME_LEVEL_NAMES,
    firstVisibleTimeDepth: firstVisible,
  });
  const cache = new CellCache({
    fetcher: input.fetcher,
    worksheetId: worksheet.id,
    ...(input.onCellError === undefined ? {} : { onError: input.onCellError }),
  });
  const disconnect = connectCellCache(controller, cache);
  const mainItems = new Map(
    [...dimensions.values()].map((dimension) => [dimension.id, dimension.mainItem.attributeId]),
  );
  const overrides = new Map(
    model.measures.flatMap((measure) =>
      measure.override === undefined ? [] : [[measure.id, measure.override] as const],
    ),
  );
  const editor =
    input.editApi === undefined
      ? undefined
      : new CellEditor({
          worksheetId: worksheet.id,
          controller,
          cache,
          interaction,
          api: input.editApi,
          timeIndex,
          dependants: weightedDependants(model.measures),
          locale: input.locale ?? userLocale(),
          reasonThreshold: (measureId) => overrides.get(measureId)?.reasonRequiredAbovePct,
          isOverrideMeasure: (measureId) => overrides.has(measureId),
          isAggregate: (row, column) =>
            column.kind === 'total' ||
            column.hasChildren ||
            isAggregateRow(row, measureDimensions.get(row.measureId) ?? [], mainItems),
        });

  const scenarios = active.map((scenario) => ({ id: scenario.id, name: scenario.name }));
  const dimensionNames = Object.fromEntries(
    model.dimensions.map((dimension) => [dimension.id, dimension.name]),
  );
  return {
    controller,
    cache,
    interaction,
    editor,
    store,
    dimensions,
    timeIndex,
    dimensionNames,
    measures: new Map(
      worksheetMeasures.map((measure) => [
        measure.id,
        {
          name: measure.name,
          numberFormat: measure.numberFormat,
          dimensionIds: cubeDimensions.get(measure.cubeId) ?? [],
        },
      ]),
    ),
    toolbar: { timeDepths: timeDepthOptions(timeIndex), scenarios, dimensionNames },
    dispose: () => {
      disconnect();
      controller.dispose();
    },
  };
}
