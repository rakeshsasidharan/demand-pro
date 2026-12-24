import type {
  AttributeValue,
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
import { CellCache, connectCellCache, weightedDependants, type CellFetcher } from './cell_cache';
import { CellEditor, isAggregatePath, type CellEditApi } from './cell_editor';
import { createInteractionStore, type InteractionStore } from './interaction_store';
import { userLocale } from '../format/number_format';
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

export interface RowDepthControl {
  readonly dimensionId: string;
  readonly name: string;
  readonly options: readonly DepthOption[];
}

/** A member as the searchable pickers list it (slicers, filters). */
export interface PickerMember {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  /** Depth below the root "All": 0 for its direct children. */
  readonly depth: number;
  /** The names of its ancestors below the root, outermost first, for example "East › Site X". */
  readonly path: string;
}

export interface SlicerControl {
  readonly dimensionId: string;
  readonly name: string;
  /** The label of the default choice, the dimension's root (D10). */
  readonly allLabel: string;
  /** Every member below the root, in tree order. */
  readonly members: readonly PickerMember[];
}

/** A level the filter can pick members from. */
export interface FilterLevel {
  /** The `PickerMember.depth` of the level's members. */
  readonly depth: number;
  readonly label: string;
}

/** An attribute of a dimension's members and every value it takes, for the filter. */
export interface FilterAttribute {
  readonly name: string;
  /** Distinct non-null values, sorted. */
  readonly values: readonly AttributeValue[];
}

/** The filter choices of one row dimension (PS §5.8, D6). */
export interface FilterControl {
  readonly dimensionId: string;
  readonly name: string;
  readonly levels: readonly FilterLevel[];
  /** Every member below the root, in tree order. */
  readonly members: readonly PickerMember[];
  readonly attributes: readonly FilterAttribute[];
}

export interface ScenarioOption {
  readonly id: string;
  readonly name: string;
}

/** The choices the worksheet toolbar offers (tech spec §10.5). */
export interface WorksheetToolbarOptions {
  readonly rowDepths: readonly RowDepthControl[];
  /** Depths as `WorksheetController.setTimeDepth` takes them: 0 is the first visible level. */
  readonly timeDepths: readonly DepthOption[];
  readonly slicers: readonly SlicerControl[];
  /** One per row dimension, in row order. */
  readonly filters: readonly FilterControl[];
  /** The active scenarios; the selector shows only when there is more than one (D7). */
  readonly scenarios: readonly ScenarioOption[];
}

/** Everything the grid view needs, built once the worksheet's data has loaded. */
export interface WorksheetRuntime {
  readonly controller: WorksheetController;
  readonly cache: CellCache;
  readonly interaction: InteractionStore;
  /** Undefined when the runtime was built without `editApi`. */
  readonly editor: CellEditor | undefined;
  readonly store: WorksheetStore;
  readonly dimensions: ReadonlyMap<string, DimensionIndex>;
  readonly timeIndex: DimensionIndex;
  readonly dimensionNames: Readonly<Record<string, string>>;
  readonly measures: ReadonlyMap<string, GridMeasure>;
  readonly toolbar: WorksheetToolbarOptions;
  dispose(): void;
}

/** The root's name when the tree has a single root (the model's "All" member). */
function rootName(index: DimensionIndex): string | undefined {
  return index.roots.length === 1 ? index.names[index.roots[0] as number] : undefined;
}

/**
 * Depth `d` shows the members at tree depth `d` and above. The root is not a level of the
 * model (its level index is 0), so tree depth `d` is the model's level `d - 1`.
 */
function rowDepthOptions(index: DimensionIndex, levels: readonly string[]): DepthOption[] {
  const options: DepthOption[] = [];
  for (let depth = 0; depth <= index.maxDepth; depth++) {
    options.push({
      depth,
      label: depth === 0 ? (rootName(index) ?? 'All') : (levels[depth - 1] ?? `Level ${depth}`),
    });
  }
  return options;
}

/** Ancestor path separator in picker rows. */
export const PATH_SEPARATOR = ' › ';

/** Every member below the single root (or every member of a forest), in tree order. */
function pickerMembers(index: DimensionIndex): PickerMember[] {
  const singleRoot = index.roots.length === 1;
  const paths = new Array<string>(index.size);
  const members: PickerMember[] = [];
  for (const member of index.dfsOrder) {
    const depth = index.depth[member] as number;
    const parent = index.parent[member] as number;
    const name = index.names[member] as string;
    if (singleRoot && depth === 0) {
      paths[member] = '';
      continue;
    }
    // Parents come before their children in DFS order, so their own path is ready. The root
    // "All" is never part of a path.
    let path = '';
    if (parent !== -1 && !(singleRoot && parent === index.roots[0])) {
      const parentPath = paths[parent] as string;
      const parentName = index.names[parent] as string;
      path = parentPath === '' ? parentName : `${parentPath}${PATH_SEPARATOR}${parentName}`;
    }
    paths[member] = path;
    members.push({
      id: index.ids[member] as string,
      name,
      code: index.codes[member] as string,
      depth: singleRoot ? depth - 1 : depth,
      path,
    });
  }
  return members;
}

function slicerControl(dimensionId: string, name: string, index: DimensionIndex): SlicerControl {
  return { dimensionId, name, allLabel: rootName(index) ?? 'All', members: pickerMembers(index) };
}

function compareValues(a: AttributeValue, b: AttributeValue): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  if (typeof a !== typeof b) {
    return typeof a < typeof b ? -1 : 1;
  }
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function filterControl(
  dimensionId: string,
  name: string,
  index: DimensionIndex,
  levels: readonly string[],
): FilterControl {
  const members = pickerMembers(index);
  const depths = [...new Set(members.map((member) => member.depth))].sort((a, b) => a - b);
  const attributes = Object.entries(index.attributes)
    .map(([attribute, values]) => ({
      name: attribute,
      values: [
        ...new Set(values.filter((value): value is Exclude<AttributeValue, null> => value != null)),
      ].sort(compareValues),
    }))
    .filter((attribute) => attribute.values.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    dimensionId,
    name,
    // Below a single root "All" (not a level of the model), picker depth `d` is the model's
    // level `d`, the same mapping the depth selectors use.
    levels: depths.map((depth) => ({ depth, label: levels[depth] ?? `Level ${depth + 1}` })),
    members,
    attributes,
  };
}

/** The toolbar's choices, from the model and the dimension trees. */
export function toolbarOptions(
  worksheet: Worksheet,
  model: ModelResponse,
  dimensions: ReadonlyMap<string, DimensionIndex>,
  timeIndex: DimensionIndex,
): WorksheetToolbarOptions {
  const byId = new Map(model.dimensions.map((dimension) => [dimension.id, dimension]));
  const levelsOf = (dimensionId: string): string[] =>
    byId.get(dimensionId)?.levels.map((level) => level.name) ?? [];
  const nameOf = (dimensionId: string): string => byId.get(dimensionId)?.name ?? dimensionId;

  const rowDepths = worksheet.rowDimensionIds.flatMap((dimensionId) => {
    const index = dimensions.get(dimensionId);
    return index === undefined
      ? []
      : [
          {
            dimensionId,
            name: nameOf(dimensionId),
            options: rowDepthOptions(index, levelsOf(dimensionId)),
          },
        ];
  });

  const time = model.dimensions.find((dimension) => dimension.kind === 'time');
  const timeLevels = time?.levels.map((level) => level.name) ?? [];
  const timeDepths: DepthOption[] = [];
  for (let depth = 0; depth <= timeIndex.maxDepth - FIRST_VISIBLE_TIME_DEPTH; depth++) {
    timeDepths.push({ depth, label: timeLevels[depth] ?? `Level ${depth + 1}` });
  }

  const slicers = worksheet.slicerDimensionIds.flatMap((dimensionId) => {
    const index = dimensions.get(dimensionId);
    return index === undefined ? [] : [slicerControl(dimensionId, nameOf(dimensionId), index)];
  });

  const filters = worksheet.rowDimensionIds.flatMap((dimensionId) => {
    const index = dimensions.get(dimensionId);
    return index === undefined
      ? []
      : [filterControl(dimensionId, nameOf(dimensionId), index, levelsOf(dimensionId))];
  });

  const scenarios = model.scenarios
    .filter((scenario) => scenario.status === 'active')
    .map((scenario) => ({ id: scenario.id, name: scenario.name }));

  return { rowDepths, timeDepths, slicers, filters, scenarios };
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
  // A member's `levelIndex` counts from the system root: 0 is the root "All", which belongs to
  // no level, and `i` is the model's level `i - 1` (tech spec §8.2). The root's entry is blank,
  // so its row shows no level badge.
  const levelNames = Object.fromEntries(
    model.dimensions
      .filter((dimension) => dimension.id !== time.id)
      .map((dimension) => [dimension.id, ['', ...dimension.levels.map((level) => level.name)]]),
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
  const editor =
    input.editApi === undefined
      ? undefined
      : new CellEditor({
          worksheetId: worksheet.id,
          controller,
          cache,
          interaction,
          api: input.editApi,
          indexes: { dimensions, timeIndex },
          dependants: weightedDependants(model.measures),
          locale: input.locale ?? userLocale(),
          isAggregate: (row, column) =>
            column.kind === 'total' || column.hasChildren || isAggregatePath(dimensions, row.path),
        });

  return {
    controller,
    cache,
    interaction,
    editor,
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
    toolbar: toolbarOptions(worksheet, model, dimensions, timeIndex),
    dispose: () => {
      disconnect();
      controller.dispose();
    },
  };
}
