import type { Aggregation } from '@demandpro/domain';
import { normalizeAggregation } from '../cube/loaded_cube';
import type { AttributeModelDocument } from '../model_document/attribute_document';
import {
  AttributeScenarioCube,
  type AttributeCubeMeasure,
  type AttributeCubeOptions,
} from './attribute_cube';
import { AttributeCubeStructure } from './structure';

/**
 * A scenario's state on the attribute model (tech spec §6.3, D27): the document it is laid out
 * on and one `AttributeScenarioCube` per cube. It is what the replica keeps when the head model
 * is in the attribute format; `ScenarioCubesMachine` builds, rebases and serialises it.
 */
export interface AttributeLoadedCube {
  readonly cube: AttributeScenarioCube;
  readonly structure: AttributeCubeStructure;
  /** The cube's measures, rules normalised to ids. */
  readonly measures: readonly AttributeCubeMeasure[];
  /** Stored values per measure id (NaN for null), as passed to the cube. */
  readonly values: ReadonlyMap<string, Float64Array>;
  readonly measureCodes: ReadonlyMap<string, string>;
  readonly modelVersion: number;
}

export interface AttributeScenarioCubes {
  readonly document: AttributeModelDocument;
  /** By cube id, in document order. */
  readonly cubes: ReadonlyMap<string, AttributeLoadedCube>;
}

/** Hold cells of one cube as `[row, week]` pairs per measure id. */
export type AttributeCubeHolds = ReadonlyMap<
  string,
  readonly { readonly row: number; readonly week: number }[]
>;

function numericOrder(a: string, b: string): number {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && x !== y ? x - y : a < b ? -1 : a > b ? 1 : 0;
}

const structures = new WeakMap<AttributeModelDocument, Map<string, AttributeCubeStructure>>();

/** The structure of a cube, built once per document and shared by every scenario on it. */
export function attributeStructureOf(
  document: AttributeModelDocument,
  cubeId: string,
): AttributeCubeStructure {
  let byCube = structures.get(document);
  if (byCube === undefined) {
    byCube = new Map();
    structures.set(document, byCube);
  }
  let structure = byCube.get(cubeId);
  if (structure === undefined) {
    structure = new AttributeCubeStructure(document, cubeId);
    byCube.set(cubeId, structure);
  }
  return structure;
}

/** The measures of a cube in display order, with rules naming dimensions and weights by id. */
export function attributeCubeMeasures(
  document: AttributeModelDocument,
  cubeId: string,
): { measures: AttributeCubeMeasure[]; measureCodes: Map<string, string> } {
  const cube = document.cubes.find((candidate) => candidate.id === cubeId);
  if (cube === undefined) {
    throw new RangeError(`cube "${cubeId}" does not exist`);
  }
  const rows = document.measures
    .filter((measure) => measure.cubeId === cubeId)
    .sort((a, b) => a.displayOrder - b.displayOrder || numericOrder(a.id, b.id));
  const dimensionIdByCode = new Map(
    document.dimensions.map((dimension) => [dimension.code, dimension.id] as const),
  );
  const measureIdByCode = new Map(rows.map((measure) => [measure.code, measure.id]));
  return {
    measures: rows.map((measure) => ({
      id: measure.id,
      aggregation: normalizeAggregation(
        measure.aggregation as Aggregation,
        dimensionIdByCode,
        measureIdByCode,
      ),
      ...(measure.override === undefined
        ? {}
        : { overrideOf: String(measure.override.baselineMeasureId) }),
    })),
    measureCodes: new Map(rows.map((measure) => [measure.id, measure.code])),
  };
}

/** A cube of `document` with the given stored values (all empty when absent) and holds. */
export function buildAttributeLoadedCube(
  document: AttributeModelDocument,
  cubeId: string,
  values?: ReadonlyMap<string, Float64Array>,
  holds?: AttributeCubeHolds,
  options: AttributeCubeOptions = {},
): AttributeLoadedCube {
  const structure = attributeStructureOf(document, cubeId);
  const { measures, measureCodes } = attributeCubeMeasures(document, cubeId);
  const size = structure.rowCount * structure.weekCount;
  const columns = new Map<string, Float64Array>();
  for (const measure of measures) {
    const column = values?.get(measure.id);
    columns.set(measure.id, column ?? new Float64Array(size).fill(Number.NaN));
  }
  const cube = new AttributeScenarioCube(structure, measures, columns, options);
  if (holds !== undefined && holds.size > 0) {
    cube.replaceHolds(holds);
  }
  return {
    cube,
    structure,
    measures,
    values: columns,
    measureCodes,
    modelVersion: document.modelVersion,
  };
}

/** A scenario with no values and no holds on `document`. */
export function emptyAttributeCubes(
  document: AttributeModelDocument,
  options: AttributeCubeOptions = {},
): AttributeScenarioCubes {
  const cubes = new Map<string, AttributeLoadedCube>();
  for (const cube of document.cubes) {
    cubes.set(cube.id, buildAttributeLoadedCube(document, cube.id, undefined, undefined, options));
  }
  return { document, cubes };
}

/** What a rebase copies from: any cube laid out by row ids and week ids. */
export interface CopySource {
  readonly rowIds: readonly string[];
  readonly weekIds: readonly string[];
  readonly weekCount: number;
  /** Stored values per measure id. */
  readonly values: ReadonlyMap<string, Float64Array>;
  readonly held: ReadonlyMap<string, readonly { readonly row: number; readonly week: number }[]>;
}

/**
 * Moves a scenario to another attribute model, or onto the attribute model from the tree model
 * at the conversion (tech spec §4.6, §13.5). Rows, weeks and measures are matched by their stable
 * ids: values and holds of what the new model keeps move over, the rest starts empty. A change
 * of attribute values (D29) keeps every row, and the new structure carries the new postings.
 */
export function rebaseAttributeCubes(
  sources: ReadonlyMap<string, CopySource>,
  document: AttributeModelDocument,
  options: AttributeCubeOptions = {},
): AttributeScenarioCubes {
  const cubes = new Map<string, AttributeLoadedCube>();
  for (const cubeDocument of document.cubes) {
    const structure = attributeStructureOf(document, cubeDocument.id);
    const { measures } = attributeCubeMeasures(document, cubeDocument.id);
    const source = sources.get(cubeDocument.id);
    const size = structure.rowCount * structure.weekCount;
    const values = new Map<string, Float64Array>();
    for (const measure of measures) {
      values.set(measure.id, new Float64Array(size).fill(Number.NaN));
    }
    const holds = new Map<string, { row: number; week: number }[]>();
    if (source !== undefined) {
      const fromRow = new Map(source.rowIds.map((id, row) => [id, row]));
      const fromWeek = new Map(source.weekIds.map((id, week) => [id, week]));
      const rowMap = Int32Array.from(structure.rowIds, (id) => fromRow.get(id) ?? -1);
      const weekMap = Int32Array.from(structure.weekIds, (id) => fromWeek.get(id) ?? -1);
      for (const [measureId, target] of values) {
        const column = source.values.get(measureId);
        if (column === undefined) {
          continue;
        }
        for (let row = 0; row < rowMap.length; row += 1) {
          const from = rowMap[row] as number;
          if (from < 0) {
            continue;
          }
          for (let week = 0; week < weekMap.length; week += 1) {
            const fromWeekAt = weekMap[week] as number;
            if (fromWeekAt >= 0) {
              target[row * structure.weekCount + week] = column[
                from * source.weekCount + fromWeekAt
              ] as number;
            }
          }
        }
      }
      const intoRow = new Map<number, number>();
      rowMap.forEach((from, row) => {
        if (from >= 0) {
          intoRow.set(from, row);
        }
      });
      const intoWeek = new Map<number, number>();
      weekMap.forEach((from, week) => {
        if (from >= 0) {
          intoWeek.set(from, week);
        }
      });
      for (const [measureId, cells] of source.held) {
        if (!values.has(measureId)) {
          continue;
        }
        const kept = cells.flatMap((cell) => {
          const row = intoRow.get(cell.row);
          const week = intoWeek.get(cell.week);
          return row === undefined || week === undefined ? [] : [{ row, week }];
        });
        if (kept.length > 0) {
          holds.set(measureId, kept);
        }
      }
    }
    cubes.set(
      cubeDocument.id,
      buildAttributeLoadedCube(document, cubeDocument.id, values, holds, options),
    );
  }
  return { document, cubes };
}

/** An attribute cube as a rebase source. */
export function attributeCopySource(loaded: AttributeLoadedCube): CopySource {
  return {
    rowIds: loaded.structure.rowIds,
    weekIds: loaded.structure.weekIds,
    weekCount: loaded.structure.weekCount,
    values: loaded.values,
    held: loaded.cube.heldCells(),
  };
}
