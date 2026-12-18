import type {
  IntersectionsResponse,
  MembersResponse,
  ModelResponse,
  Worksheet,
} from '@demandpro/domain';
import {
  buildDimensionIndex,
  decodeCubeIntersections,
  type CubeIntersections,
  type DimensionIndex,
  type ProjectionMeasure,
} from '@demandpro/hierarchy';
import { CellCache, connectCellCache, type CellFetcher } from './cell_cache';
import { createInteractionStore, type InteractionStore } from './interaction_store';
import type { ViewStateStorage } from './storage';
import { defaultViewState } from './view_state';
import { WorksheetController } from './worksheet_controller';
import { createWorksheetStore, type WorksheetStore } from './worksheet_store';
import type { GridMeasure } from './grid/worksheet_grid_view';

/** Time levels above the first visible one: the model's time tree has a synthetic root. */
export const FIRST_VISIBLE_TIME_DEPTH = 1;

export interface WorksheetRuntimeInput {
  readonly worksheet: Worksheet;
  readonly model: ModelResponse;
  /** The members of every dimension the worksheet uses, and of the time dimension. */
  readonly members: ReadonlyMap<string, MembersResponse>;
  /** The intersections of every cube the worksheet's measures belong to. */
  readonly intersections: ReadonlyMap<string, IntersectionsResponse>;
  readonly fetcher: CellFetcher;
  readonly storage: ViewStateStorage | undefined;
  readonly onCellError?: (error: unknown) => void;
}

/** Everything the grid view needs, built once the worksheet's data has loaded. */
export interface WorksheetRuntime {
  readonly controller: WorksheetController;
  readonly cache: CellCache;
  readonly interaction: InteractionStore;
  readonly store: WorksheetStore;
  readonly dimensions: ReadonlyMap<string, DimensionIndex>;
  readonly timeIndex: DimensionIndex;
  readonly dimensionNames: Readonly<Record<string, string>>;
  readonly measures: ReadonlyMap<string, GridMeasure>;
  dispose(): void;
}

/** The dimension ids and cubes the worksheet needs data for, in a stable order. */
export function worksheetDataNeeds(
  worksheet: Worksheet,
  model: ModelResponse,
): { dimensionIds: string[]; cubeIds: string[] } {
  const time = model.dimensions.find((dimension) => dimension.kind === 'time');
  const measures = model.measures.filter((measure) => worksheet.measureIds.includes(measure.id));
  const cubeIds = [...new Set(measures.map((measure) => measure.cubeId))];
  const cubes = model.cubes.filter((cube) => cubeIds.includes(cube.id));
  const dimensionIds = new Set<string>([
    ...worksheet.rowDimensionIds,
    ...worksheet.slicerDimensionIds,
    ...cubes.flatMap((cube) => cube.dimensionIds),
  ]);
  if (time !== undefined) {
    dimensionIds.add(time.id);
  }
  return { dimensionIds: [...dimensionIds], cubeIds };
}

/**
 * Builds the controller, cell cache and stores for a loaded worksheet. This function has no
 * side effects beyond the objects it returns; fetching happens in the cache, through `fetcher`.
 */
export function createWorksheetRuntime(input: WorksheetRuntimeInput): WorksheetRuntime {
  const { worksheet, model } = input;
  const time = model.dimensions.find((dimension) => dimension.kind === 'time');
  if (time === undefined) {
    throw new Error('the model has no time dimension');
  }
  const indexes = new Map<string, DimensionIndex>();
  for (const [dimensionId, response] of input.members) {
    indexes.set(dimensionId, buildDimensionIndex(response.members));
  }
  const timeIndex = indexes.get(time.id);
  if (timeIndex === undefined) {
    throw new Error('the members of the time dimension are missing');
  }
  const dimensions = new Map([...indexes].filter(([dimensionId]) => dimensionId !== time.id));

  const worksheetMeasures = model.measures
    .filter((measure) => worksheet.measureIds.includes(measure.id))
    .sort((a, b) => a.displayOrder - b.displayOrder);
  const cubeDimensions = new Map(model.cubes.map((cube) => [cube.id, cube.dimensionIds]));
  const measures: ProjectionMeasure[] = worksheetMeasures.map((measure) => ({
    id: measure.id,
    displayOrder: measure.displayOrder,
    dimensionIds: cubeDimensions.get(measure.cubeId) ?? [],
  }));
  const cubes: CubeIntersections[] = [];
  for (const [cubeId, response] of input.intersections) {
    cubes.push(decodeCubeIntersections(cubeId, response.dimensionIds, response.intersections));
  }

  const store = createWorksheetStore({
    worksheetId: worksheet.id,
    defaults: defaultViewState(worksheet.defaultView, FIRST_VISIBLE_TIME_DEPTH),
    storage: input.storage,
  });
  const active = model.scenarios.filter((scenario) => scenario.status === 'active');
  const chosen = store.getState().scenarioId;
  if (chosen === undefined || !active.some((scenario) => scenario.id === chosen)) {
    const fallback = active.find((scenario) => scenario.isDefault) ?? active[0];
    store.getState().setScenario(fallback?.id);
  }

  const interaction = createInteractionStore();
  const levelNames = Object.fromEntries(
    model.dimensions
      .filter((dimension) => dimension.id !== time.id)
      .map((dimension) => [dimension.id, dimension.levels.map((level) => level.name)]),
  );
  const controller = new WorksheetController({
    worksheet,
    store,
    interaction,
    dimensions,
    timeIndex,
    cubes,
    measures,
    levelNames,
    timeLevelNames: time.levels.map((level) => level.name),
    firstVisibleTimeDepth: FIRST_VISIBLE_TIME_DEPTH,
  });
  const cache = new CellCache({
    fetcher: input.fetcher,
    worksheetId: worksheet.id,
    ...(input.onCellError === undefined ? {} : { onError: input.onCellError }),
  });
  const disconnect = connectCellCache(controller, cache);

  return {
    controller,
    cache,
    interaction,
    store,
    dimensions,
    timeIndex,
    dimensionNames: Object.fromEntries(
      model.dimensions.map((dimension) => [dimension.id, dimension.name]),
    ),
    measures: new Map(
      worksheetMeasures.map((measure) => [
        measure.id,
        { name: measure.name, numberFormat: measure.numberFormat },
      ]),
    ),
    dispose: () => {
      disconnect();
      controller.dispose();
    },
  };
}
