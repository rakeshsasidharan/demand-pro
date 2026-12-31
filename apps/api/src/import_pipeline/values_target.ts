import { attributeStructureOf } from '../attribute_cube/attribute_state';
import { cubeStructureOf } from '../cube';
import { ImportError } from '../import/report';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
  TimeAttributeDimension,
} from '../model_document/attribute_document';
import { tupleKey, type LoadedModel } from '../model_document/loaded_model';

/** A scenario a file line can name. */
export interface TargetScenario {
  readonly id: string;
  readonly code: string;
  readonly status: string;
}

/** A measure of the target cube, in the order lines refer to them. */
export interface TargetMeasure {
  readonly id: string;
  readonly code: string;
  readonly editable: boolean;
}

/** What a week column of a file is, against the target cube's weeks. */
export type WeekResolution =
  | { readonly kind: 'week'; readonly week: number; readonly closed: boolean }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'not_week' };

/**
 * One cube of the head model as a values or holds file is checked against it (tech spec §5),
 * in either model format: the tree model names intersections by leaf member codes, the
 * attribute model by main item codes (D27). The scan and the merge only see this.
 */
export interface ValuesTarget {
  readonly cubeId: string;
  readonly cubeCode: string;
  /** The model version the file is checked against; the commits are fenced on it. */
  readonly modelVersion: number;
  /** The codes of the cube's dimensions, in cube order: the file's key columns. */
  readonly dimensionCodes: readonly string[];
  /** What a line's dimension value is called in an issue: a member or a main item. */
  readonly itemNoun: 'member' | 'main item';
  readonly rowCount: number;
  readonly weekCount: number;
  /** The cube's measures. */
  readonly measures: readonly TargetMeasure[];
  /** The cube of every measure of the model, by measure code. */
  readonly measureCubeByCode: ReadonlyMap<string, string>;
  readonly scenarioByCode: ReadonlyMap<string, TargetScenario>;
  week(code: string): WeekResolution;
  /** The id of the member (or main item) with this code in cube dimension `position`. */
  itemId(position: number, code: string): string | undefined;
  /** The cube row of the intersection of these member (or main item) ids, in cube order. */
  rowOf(ids: readonly string[]): number | undefined;
}

function requireCubeIndex(cubes: readonly { code: string }[], cubeCode: string): number {
  const index = cubes.findIndex((cube) => cube.code === cubeCode);
  if (index < 0) {
    throw new ImportError(`unknown cube "${cubeCode}"`);
  }
  return index;
}

/** A cube of the tree model: intersections of leaf members, weeks as leaves of the time tree. */
export function treeValuesTarget(model: LoadedModel, cubeCode: string): ValuesTarget {
  const { document } = model;
  const cubeIndex = requireCubeIndex(document.cubes, cubeCode);
  const cube = document.cubes[cubeIndex] as (typeof document.cubes)[number];
  const dimensionIndexes = cube.dimensionIds.map(
    (id) => model.dimensionIndexById.get(id) as number,
  );
  const structure = cubeStructureOf(model, cubeIndex);
  const timeIndex = document.dimensions.findIndex((dimension) => dimension.kind === 'time');
  const timeRows = timeIndex === -1 ? undefined : model.dimensions[timeIndex]?.rowByCode;
  const statuses = timeIndex === -1 ? undefined : document.dimensions[timeIndex]?.members.statuses;
  const time = structure.time;
  const timeByCode = new Map(time.codes.map((code, index) => [code, index]));
  const rowByCode = dimensionIndexes.map((index) => model.dimensions[index]?.rowByCode);
  const memberIds = dimensionIndexes.map((index) => document.dimensions[index]?.members.ids);
  const intersectionRows = model.intersectionRowByKey[cubeIndex] as ReadonlyMap<string, number>;
  return {
    cubeId: cube.id,
    cubeCode,
    modelVersion: document.modelVersion,
    dimensionCodes: dimensionIndexes.map((index) => document.dimensions[index]?.code as string),
    itemNoun: 'member',
    rowCount: structure.rowCount,
    weekCount: structure.weekCount,
    measures: document.measures
      .filter((measure) => measure.cubeId === cube.id)
      .map((measure) => ({ id: measure.id, code: measure.code, editable: measure.editable })),
    measureCubeByCode: new Map(document.measures.map((measure) => [measure.code, measure.cubeId])),
    scenarioByCode: new Map(document.scenarios.map((scenario) => [scenario.code, scenario])),
    week: (code) => {
      const member = timeByCode.get(code);
      if (member === undefined) {
        return { kind: 'unknown' };
      }
      if (time.isLeaf[member] !== 1) {
        return { kind: 'not_week' };
      }
      const row = timeRows?.get(code);
      return {
        kind: 'week',
        week: time.leafLo[member] as number,
        closed: row !== undefined && statuses?.[row] === 'closed',
      };
    },
    itemId: (position, code) => {
      const row = rowByCode[position]?.get(code);
      return row === undefined ? undefined : (memberIds[position]?.[row] as string);
    },
    rowOf: (ids) => {
      const intersection = intersectionRows.get(tupleKey(ids));
      return intersection === undefined
        ? undefined
        : structure.rowOf.get(cube.intersections.ids[intersection] as string);
    },
  };
}

/**
 * A cube of the attribute model (tech spec §4.6, D27): each key column holds the code of a main
 * item of its dimension, and the week columns name weeks of the time dimension by code.
 */
export function attributeValuesTarget(
  document: AttributeModelDocument,
  cubeCode: string,
): ValuesTarget {
  const cubeIndex = requireCubeIndex(document.cubes, cubeCode);
  const cube = document.cubes[cubeIndex] as (typeof document.cubes)[number];
  const structure = attributeStructureOf(document, cube.id);
  const dimensions = cube.dimensionIds.map(
    (id) =>
      document.dimensions.find((dimension) => dimension.id === id) as StandardAttributeDimension,
  );
  const itemByCode = dimensions.map(
    (dimension) =>
      new Map(dimension.mainItems.codes.map((code, at) => [code, dimension.mainItems.ids[at]])),
  );
  const time = document.dimensions.find(
    (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
  );
  const timeByCode = new Map(time?.members.codes.map((code, at) => [code, at]) ?? []);
  // Intersection ids by their main item ids, in cube order.
  const intersectionByItems = new Map<string, string>();
  cube.intersections.ids.forEach((id, at) => {
    intersectionByItems.set(
      tupleKey(cube.intersections.members.map((column) => column[at] as string)),
      id,
    );
  });
  return {
    cubeId: cube.id,
    cubeCode,
    modelVersion: document.modelVersion,
    dimensionCodes: dimensions.map((dimension) => dimension.code),
    itemNoun: 'main item',
    rowCount: structure.rowCount,
    weekCount: structure.weekCount,
    measures: document.measures
      .filter((measure) => measure.cubeId === cube.id)
      .map((measure) => ({ id: measure.id, code: measure.code, editable: measure.editable })),
    measureCubeByCode: new Map(document.measures.map((measure) => [measure.code, measure.cubeId])),
    scenarioByCode: new Map(document.scenarios.map((scenario) => [scenario.code, scenario])),
    week: (code) => {
      const at = timeByCode.get(code);
      if (at === undefined || time === undefined) {
        return { kind: 'unknown' };
      }
      if (time.members.levels[at] !== 'week') {
        return { kind: 'not_week' };
      }
      const week = structure.weekPosition(time.members.ids[at] as string);
      if (week < 0) {
        return { kind: 'unknown' };
      }
      return { kind: 'week', week, closed: time.members.statuses[at] === 'closed' };
    },
    itemId: (position, code) => itemByCode[position]?.get(code),
    rowOf: (ids) => {
      const intersection = intersectionByItems.get(tupleKey(ids));
      return intersection === undefined ? undefined : structure.rowOf.get(intersection);
    },
  };
}
