import type { Aggregation, RowPath } from '@demandpro/domain';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
} from '../model_document/attribute_document';
import { convertToAttributes } from '../model_document/convert_attributes';
import { buildDemoDocument, type DemoOptions } from '../model_document/test_support';
import { AttributeScenarioCube, type AttributeCubeMeasure } from './attribute_cube';
import { AttributeCubeStructure, type ResolvedStep } from './structure';

/** A tiny deterministic generator (mulberry32), so property tests reproduce. */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CubeFixture {
  readonly document: AttributeModelDocument;
  readonly structure: AttributeCubeStructure;
  readonly measures: AttributeCubeMeasure[];
  readonly values: Map<string, Float64Array>;
  readonly cube: AttributeScenarioCube;
  readonly cubeId: string;
  /** Every attribute id of the cube's dimensions with its value ids (and the main item's ids). */
  readonly attributes: { attributeId: string; valueIds: string[]; dimensionId: string }[];
}

/** The demo model converted to attribute dimensions, with random values for UNITS and PRICE. */
export function cubeFixture(
  options: DemoOptions & { seed?: number; fill?: number; aggregation?: Aggregation } = {},
): CubeFixture {
  const document = convertToAttributes(
    buildDemoDocument({ products: 12, locations: 4, years: 1, ...options }),
  ).document;
  return cubeFrom(document, options);
}

export function cubeFrom(
  document: AttributeModelDocument,
  options: {
    seed?: number;
    fill?: number;
    aggregation?: Aggregation;
    cubeOptions?: ConstructorParameters<typeof AttributeScenarioCube>[3];
  } = {},
): CubeFixture {
  const cubeDocument = document.cubes[0];
  if (cubeDocument === undefined) {
    throw new Error('no cube');
  }
  const structure = new AttributeCubeStructure(document, cubeDocument.id);
  const random = prng(options.seed ?? 1);
  const units = document.measures.find((m) => m.code === 'UNITS');
  const price = document.measures.find((m) => m.code === 'PRICE');
  const measures: AttributeCubeMeasure[] = [
    { id: 'units', aggregation: options.aggregation ?? { default: 'sum' } },
    { id: 'price', aggregation: { default: 'weightedAverage', weightMeasureId: 'units' } },
  ];
  void units;
  void price;
  const size = structure.rowCount * structure.weekCount;
  const make = (scale: number): Float64Array => {
    const column = new Float64Array(size);
    for (let at = 0; at < size; at += 1) {
      column[at] = random() < (options.fill ?? 0.9) ? Math.round(random() * scale) : Number.NaN;
    }
    return column;
  };
  const values = new Map([
    ['units', make(100)],
    ['price', make(20)],
  ]);
  const attributes: CubeFixture['attributes'] = [];
  for (const id of cubeDocument.dimensionIds) {
    const dimension = document.dimensions.find((d) => d.id === id) as StandardAttributeDimension;
    attributes.push({
      attributeId: dimension.mainItem.attributeId,
      valueIds: dimension.mainItems.ids,
      dimensionId: id,
    });
    for (const attribute of dimension.attributes) {
      attributes.push({
        attributeId: attribute.id,
        valueIds: attribute.values.ids,
        dimensionId: id,
      });
    }
  }
  return {
    document,
    structure,
    measures,
    values,
    cube: new AttributeScenarioCube(structure, measures, values, options.cubeOptions),
    cubeId: cubeDocument.id,
    attributes,
  };
}

/** A random row path of 0 to `max` steps on distinct attributes, in random order. */
export function randomPath(fixture: CubeFixture, random: () => number, max = 5): RowPath {
  const pool = [...fixture.attributes].sort(() => random() - 0.5);
  const count = Math.floor(random() * (max + 1));
  return pool.slice(0, count).map((attribute) => ({
    attributeId: attribute.attributeId,
    valueId: attribute.valueIds[Math.floor(random() * attribute.valueIds.length)] as string,
  }));
}

/** The rows of a scope found the slow way: every row checked against every step. */
export function bruteForceRows(
  structure: AttributeCubeStructure,
  steps: readonly ResolvedStep[],
): number[] {
  const rows: number[] = [];
  for (let row = 0; row < structure.rowCount; row += 1) {
    if (steps.every((step) => structure.matches(row, step))) {
      rows.push(row);
    }
  }
  return rows;
}
