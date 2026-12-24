import type { Aggregation } from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import { membersOf } from '../model_document/document_read_service';
import type { LoadedModel } from '../model_document/loaded_model';
import { normalizeAggregation, type LoadedCube } from './load_from_db';
import { ScenarioCube, type CubeMeasure, type ScenarioCubeOptions } from './scenario_cube';
import { buildCubeStructure, type CubeStructure } from './structure';

/**
 * The state of one scenario in a replica (design §5.1, §10): the model it is laid out on and one
 * in-memory cube per cube of that model, each with its base values and holds.
 */
export interface ScenarioCubes {
  readonly model: LoadedModel;
  /** By cube id, in document order. */
  readonly cubes: ReadonlyMap<string, LoadedCube>;
}

/** Hold cells of one cube as `[row, week]` leaf pairs per measure id. */
export type CubeHolds = ReadonlyMap<string, ReadonlyArray<{ row: number; week: number }>>;

const dimensionIndexes = new WeakMap<LoadedModel, Map<string, DimensionIndex>>();

/** The hierarchy index of a dimension of `model`, built once per model. */
export function dimensionIndexOf(model: LoadedModel, dimensionId: string): DimensionIndex {
  let byDimension = dimensionIndexes.get(model);
  if (byDimension === undefined) {
    byDimension = new Map();
    dimensionIndexes.set(model, byDimension);
  }
  let index = byDimension.get(dimensionId);
  if (index === undefined) {
    index = buildDimensionIndex(membersOf(model, dimensionId));
    byDimension.set(dimensionId, index);
  }
  return index;
}

function numericOrder(a: string, b: string): number {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && x !== y ? x - y : a < b ? -1 : a > b ? 1 : 0;
}

/** The shape of a cube on `model`: structure, measures with ids, and measure codes. */
function cubeShape(
  model: LoadedModel,
  cubeIndex: number,
): Pick<LoadedCube, 'structure' | 'measures' | 'measureCodes'> {
  const { document } = model;
  const cube = document.cubes[cubeIndex];
  if (cube === undefined) {
    throw new RangeError(`the model has no cube #${cubeIndex}`);
  }
  const timeDimension = document.dimensions.find((dimension) => dimension.kind === 'time');
  if (timeDimension === undefined) {
    throw new RangeError('the model has no time dimension');
  }
  const dimensions = cube.dimensionIds.map((id) => dimensionIndexOf(model, id));
  const time = dimensionIndexOf(model, timeDimension.id);
  const { ids, members } = cube.intersections;
  const intersections = ids.map((id, row) => ({
    id,
    positions: cube.dimensionIds.map((_, d) => {
      const memberId = members[d]?.[row] as string;
      const member = dimensions[d]?.idToIndex.get(memberId);
      const position = member === undefined ? undefined : dimensions[d]?.leafLo[member];
      if (position === undefined) {
        throw new RangeError(`intersection ${id} refers to an unknown member ${memberId}`);
      }
      return position;
    }),
  }));
  const structure = buildCubeStructure({
    cubeId: cube.id,
    dimensionIds: cube.dimensionIds,
    timeDimensionId: timeDimension.id,
    dimensions,
    time,
    intersections,
  });
  const measureRows = document.measures
    .filter((measure) => measure.cubeId === cube.id)
    .sort((a, b) => a.displayOrder - b.displayOrder || numericOrder(a.id, b.id));
  const dimensionIdByCode = new Map<string, string>([
    ...cube.dimensionIds.map((id) => {
      const dimension = document.dimensions[model.dimensionIndexById.get(id) as number];
      return [dimension?.code as string, id] as const;
    }),
    [timeDimension.code, timeDimension.id],
  ]);
  const measureIdByCode = new Map(measureRows.map((measure) => [measure.code, measure.id]));
  const measures: CubeMeasure[] = measureRows.map((measure) => ({
    id: measure.id,
    aggregation: normalizeAggregation(
      measure.aggregation as Aggregation,
      dimensionIdByCode,
      measureIdByCode,
    ),
    ...(measure.override === undefined
      ? {}
      : { overrideOf: String(measure.override.baselineMeasureId) }),
  }));
  return {
    structure,
    measures,
    measureCodes: new Map(measureRows.map((measure) => [measure.id, measure.code])),
  };
}

/** The structure of a cube of `model`: its rows (intersections) and weeks, without any values. */
export function cubeStructureOf(model: LoadedModel, cubeIndex: number): CubeStructure {
  return cubeShape(model, cubeIndex).structure;
}

/** The week member id at each week index of a cube structure. */
export function weekIdsOf(loaded: Pick<LoadedCube, 'structure'>): string[] {
  const { time, weekCount } = loaded.structure;
  const ids = new Array<string>(weekCount);
  for (let member = 0; member < time.size; member += 1) {
    if (time.isLeaf[member] === 1) {
      ids[time.leafLo[member] as number] = time.ids[member] as string;
    }
  }
  return ids;
}

/** A cube over `model` with the given values (all empty when absent) and holds. */
export function buildLoadedCube(
  model: LoadedModel,
  cubeIndex: number,
  values?: ReadonlyMap<string, Float64Array>,
  holds?: CubeHolds,
  options: ScenarioCubeOptions = {},
): LoadedCube {
  const shape = cubeShape(model, cubeIndex);
  const size = shape.structure.rowCount * shape.structure.weekCount;
  const columns = new Map<string, Float64Array>();
  for (const measure of shape.measures) {
    columns.set(measure.id, values?.get(measure.id) ?? new Float64Array(size).fill(Number.NaN));
  }
  const cube = new ScenarioCube(shape.structure, shape.measures, columns, options);
  if (holds !== undefined && holds.size > 0) {
    cube.replaceHolds(holds);
  }
  return {
    cube,
    structure: shape.structure,
    get version(): number {
      return cube.version;
    },
    modelVersion: model.document.modelVersion,
    measures: shape.measures,
    values: columns,
    measureCodes: shape.measureCodes,
  };
}

/** A scenario with no values and no holds on `model`. */
export function emptyScenarioCubes(
  model: LoadedModel,
  options: ScenarioCubeOptions = {},
): ScenarioCubes {
  const cubes = new Map<string, LoadedCube>();
  model.document.cubes.forEach((cube, index) => {
    cubes.set(cube.id, buildLoadedCube(model, index, undefined, undefined, options));
  });
  return { model, cubes };
}

/**
 * Moves a scenario to another model (design §13.5). Rows, weeks and measures are matched by
 * their stable ids: values and holds of what the new model keeps move over, new rows, weeks and
 * measures start empty. What the new model drops holds no values (the D16 guards ensure it
 * before the switch), so nothing a user entered is lost.
 */
export function rebaseScenarioCubes(
  state: ScenarioCubes,
  model: LoadedModel,
  options: ScenarioCubeOptions = {},
): ScenarioCubes {
  const cubes = new Map<string, LoadedCube>();
  model.document.cubes.forEach((cubeDocument, index) => {
    const from = state.cubes.get(cubeDocument.id);
    const next = buildLoadedCube(model, index, undefined, undefined, options);
    if (from !== undefined) {
      copyInto(from, next);
    }
    cubes.set(cubeDocument.id, next);
  });
  return { model, cubes };
}

function copyInto(from: LoadedCube, into: LoadedCube): void {
  const fromRows = from.structure.rowOf;
  const fromWeeks = new Map(weekIdsOf(from).map((id, week) => [id, week]));
  const intoWeeks = weekIdsOf(into);
  const rowMap = new Int32Array(into.structure.rowCount);
  for (let row = 0; row < rowMap.length; row += 1) {
    rowMap[row] = fromRows.get(into.structure.rowIds[row] as string) ?? -1;
  }
  const weekMap = new Int32Array(into.structure.weekCount);
  for (let week = 0; week < weekMap.length; week += 1) {
    weekMap[week] = fromWeeks.get(intoWeeks[week] as string) ?? -1;
  }
  const fromStride = from.structure.weekCount;
  const intoStride = into.structure.weekCount;
  for (const [measureId, target] of into.values) {
    const source = from.values.get(measureId);
    if (source === undefined) {
      continue;
    }
    for (let row = 0; row < rowMap.length; row += 1) {
      const fromRow = rowMap[row] as number;
      if (fromRow < 0) {
        continue;
      }
      for (let week = 0; week < weekMap.length; week += 1) {
        const fromWeek = weekMap[week] as number;
        if (fromWeek >= 0) {
          target[row * intoStride + week] = source[fromRow * fromStride + fromWeek] as number;
        }
      }
    }
  }
  const held = new Map<string, Array<{ row: number; week: number }>>();
  const inverseRow = new Map<number, number>();
  rowMap.forEach((fromRow, row) => {
    if (fromRow >= 0) {
      inverseRow.set(fromRow, row);
    }
  });
  const inverseWeek = new Map<number, number>();
  weekMap.forEach((fromWeek, week) => {
    if (fromWeek >= 0) {
      inverseWeek.set(fromWeek, week);
    }
  });
  for (const [measureId, cells] of from.cube.heldCells()) {
    if (!into.values.has(measureId)) {
      continue;
    }
    const kept = cells.flatMap((cell) => {
      const row = inverseRow.get(cell.row);
      const week = inverseWeek.get(cell.week);
      return row === undefined || week === undefined ? [] : [{ row, week }];
    });
    if (kept.length > 0) {
      held.set(measureId, kept);
    }
  }
  if (held.size > 0) {
    into.cube.replaceHolds(held);
  }
}
