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

/** The scale target as a document: 50,000 intersections and a worksheet of 10 row attributes. */
export interface ScaleDocument {
  readonly document: AttributeModelDocument;
  readonly product: StandardAttributeDimension;
  readonly location: StandardAttributeDimension;
  /** The ten row attributes of the worksheet, outermost first: 8 of Product, 2 of Location. */
  readonly rows: readonly { dimensionId: string; attributeId: string }[];
}

/**
 * The demo model at the scale target (5,000 products × 10 locations, two years of weeks),
 * converted to attribute dimensions, with Product carrying ten attributes: Category, Family, the
 * product's own and seven synthetic ones of 5 to 26 values. The worksheet's rows are ten row
 * attributes from two dimensions (tech spec §12): eight of Product and two of Location. The
 * worksheet keeps the id of the demo's own unless `worksheetId` names another. `shape` gives
 * the other way to reach 50,000 intersections: 50,000 products at one location.
 */
export function scaleDocument(
  worksheetId?: string,
  seed = 5,
  shape: { products: number; locations: number } = { products: 5000, locations: 10 },
): ScaleDocument {
  const document = convertToAttributes(buildDemoDocument({ ...shape, years: 2 })).document;
  const standard = document.dimensions.filter(
    (dimension): dimension is StandardAttributeDimension => dimension.kind === 'standard',
  );
  const product = standard.find((dimension) => dimension.code === 'PRODUCT');
  const location = standard.find((dimension) => dimension.code === 'LOCATION');
  if (product === undefined || location === undefined) {
    throw new Error('the demo model has no product or location dimension');
  }
  const random = prng(seed);
  for (let n = 0; n < 7; n += 1) {
    const id = `x${String(n)}`;
    const valueCount = 5 + n * 3;
    product.attributes.push({
      id,
      code: `EXTRA-${String(n)}`,
      name: `Extra ${String(n)}`,
      values: {
        ids: Array.from({ length: valueCount + 1 }, (_, v) => `x${String(n)}v${String(v)}`),
        codes: [...Array.from({ length: valueCount }, (_, v) => `V${String(v)}`), '-'],
        descriptions: [...Array.from({ length: valueCount }, (_, v) => `Value ${String(v)}`), '-'],
        sortOrders: Array.from({ length: valueCount + 1 }, (_, v) => v),
      },
    });
    product.mainItems.valueIndex[id] = Int32Array.from(product.mainItems.ids, () =>
      Math.floor(random() * valueCount),
    );
  }
  const byCode = (code: string): string => {
    const attribute = product.attributes.find((candidate) => candidate.code === code);
    if (attribute === undefined) {
      throw new Error(`the product dimension has no attribute ${code}`);
    }
    return attribute.id;
  };
  const regionId = location.attributes[0]?.id;
  if (regionId === undefined) {
    throw new Error('the location dimension has no attribute');
  }
  const rows = [
    byCode('CATEGORY'),
    byCode('FAMILY'),
    byCode('EXTRA-0'),
    byCode('EXTRA-1'),
    byCode('EXTRA-2'),
    byCode('EXTRA-3'),
    byCode('EXTRA-4'),
    product.mainItem.attributeId,
  ]
    .map((attributeId) => ({ dimensionId: product.id, attributeId }))
    .concat([
      { dimensionId: location.id, attributeId: regionId },
      { dimensionId: location.id, attributeId: location.mainItem.attributeId },
    ]);
  const periods = document.dimensions.flatMap((dimension) =>
    dimension.kind === 'time' ? [dimension.members.ids] : [],
  )[0];
  if (periods === undefined) {
    throw new Error('the demo model has no time dimension');
  }
  document.worksheets = [
    {
      id: worksheetId ?? document.worksheets[0]?.id ?? '1',
      name: 'Scale',
      rows,
      measureIds: document.measures
        .filter((measure) => measure.code === 'UNITS' || measure.code === 'FORECAST')
        .map((measure) => measure.id),
      horizon: { startPeriodId: periods[0] as string, endPeriodId: periods.at(-1) as string },
      defaultView: { rowDepth: 1, timeDepth: 1 },
      hideNonDimensionedMeasures: false,
    },
  ];
  return { document, product, location, rows };
}
