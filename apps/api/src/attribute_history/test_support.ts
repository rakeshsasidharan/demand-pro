import type { PathStep } from '@demandpro/domain';
import { AttributeCubeStructure } from '../attribute_cube';
import { auditItemsOf, type AuditItem } from '../event_log/audit_projection';
import { encodeDelta, type DeltaAuditRow } from '../cube/cell_delta';
import type { BlobStore } from '../event_log/log_store';
import { DELTA_SUMMARY_FORMAT, sealBody } from '../event_log/stored_format';
import type { LogEntry } from '../event_log/log_types';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
} from '../model_document/attribute_document';
import { convertToAttributes } from '../model_document/convert_attributes';
import { buildDemoDocument } from '../model_document/test_support';
import { buildChangeSummary, encodeChangeSummary, type ChangedCell } from './change_summary';

/**
 * The model of the #231 acceptance case: twenty server types in two families, Turin (the first
 * ten) and Milan, and a Vendor attribute that makes four Turin server types Altos and every
 * other one Dell. One location, so each server type is one intersection row.
 */
export interface HistoryFixture {
  readonly document: AttributeModelDocument;
  readonly structure: AttributeCubeStructure;
  readonly scenarioId: string;
  /** A sum measure and a non-sum one of the cube. */
  readonly sumMeasureId: string;
  readonly averageMeasureId: string;
  readonly product: StandardAttributeDimension;
  readonly family: { attributeId: string; turin: string; milan: string };
  readonly vendor: { attributeId: string; altos: string; dell: string };
  /** Main item ids of the Turin server types, in order; the first four are Altos. */
  readonly turinItems: readonly string[];
  readonly firstWeek: string;
  /** A period that holds the first week only, and one that does not meet it. */
  readonly yearId: string;
  readonly otherWeek: string;
  /** Intersection row of a main item (one location). */
  rowOf(mainItemId: string): number;
  /** The path step of a main item. */
  mainItem(mainItemId: string): PathStep;
}

export const VENDOR_ATTRIBUTE = 'a-vendor';

export function historyFixture(): HistoryFixture {
  const document = convertToAttributes(
    buildDemoDocument({ products: 20, locations: 1, years: 1 }),
  ).document;
  const product = document.dimensions.find(
    (dimension): dimension is StandardAttributeDimension =>
      dimension.kind === 'standard' && dimension.code === 'PRODUCT',
  ) as StandardAttributeDimension;
  const familyAttribute = product.attributes.find((attribute) => attribute.code === 'FAMILY');
  if (familyAttribute === undefined) {
    throw new Error('the demo product dimension has no Family attribute');
  }
  const familyColumn = product.mainItems.valueIndex[familyAttribute.id] as Int32Array;
  const turinPosition = familyColumn[0] as number;
  familyAttribute.values.descriptions[turinPosition] = 'Turin';
  const milanPosition = familyColumn[product.mainItems.ids.length - 1] as number;
  familyAttribute.values.descriptions[milanPosition] = 'Milan';
  const turinItems = product.mainItems.ids.filter((_, at) => familyColumn[at] === turinPosition);

  const vendorColumn = new Int32Array(product.mainItems.ids.length).fill(1);
  turinItems.slice(0, 4).forEach((id) => {
    vendorColumn[product.mainItems.ids.indexOf(id)] = 0;
  });
  product.attributes.push({
    id: VENDOR_ATTRIBUTE,
    code: 'VENDOR',
    name: 'Vendor',
    values: {
      ids: ['v-altos', 'v-dell'],
      codes: ['ALTOS-COMPUTING', 'DELL'],
      descriptions: ['Altos Computing', 'Dell'],
      sortOrders: [1, 2],
    },
  });
  product.mainItems.valueIndex[VENDOR_ATTRIBUTE] = vendorColumn;

  const cube = document.cubes[0];
  if (cube === undefined) {
    throw new Error('the demo model has no cube');
  }
  const structure = new AttributeCubeStructure(document, cube.id);
  const productDimension = structure.dimensionIds.indexOf(product.id);
  const sum = document.measures.find(
    (measure) => measure.cubeId === cube.id && measure.aggregation.default === 'sum',
  );
  const average = document.measures.find(
    (measure) => measure.cubeId === cube.id && measure.aggregation.default !== 'sum',
  );
  if (sum === undefined || average === undefined) {
    throw new Error('the demo cube needs a sum and a non-sum measure');
  }
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  const yearId =
    time?.kind === 'time' ? (time.members.ids[time.members.levels.indexOf('year')] as string) : '';
  return {
    document,
    structure,
    scenarioId: document.scenarios[0]?.id as string,
    sumMeasureId: sum.id,
    averageMeasureId: average.id,
    product,
    family: {
      attributeId: familyAttribute.id,
      turin: familyAttribute.values.ids[turinPosition] as string,
      milan: familyAttribute.values.ids[milanPosition] as string,
    },
    vendor: { attributeId: VENDOR_ATTRIBUTE, altos: 'v-altos', dell: 'v-dell' },
    turinItems,
    firstWeek: structure.weekIds[0] as string,
    otherWeek: structure.weekIds[5] as string,
    yearId,
    rowOf(mainItemId: string): number {
      const position = structure.mainItemPosition(productDimension, mainItemId);
      for (let row = 0; row < structure.rowCount; row += 1) {
        if (structure.positions[row * structure.stride + productDimension] === position) {
          return row;
        }
      }
      throw new Error(`main item ${mainItemId} has no row`);
    },
    mainItem(mainItemId: string): PathStep {
      return { attributeId: product.mainItem.attributeId, valueId: mainItemId };
    },
  };
}

export function auditRow(
  measureId: string,
  scope: Record<string, unknown>,
  overrides: Partial<DeltaAuditRow> = {},
): DeltaAuditRow {
  return {
    measureId,
    scope,
    oldAggregate: null,
    newAggregate: 100,
    method: 'equal',
    factor: null,
    leafCount: 10,
    heldCount: 0,
    reasonCode: null,
    note: null,
    ...overrides,
  };
}

/**
 * The audit items the projection writes for one delta entry: its rows, each with the change
 * summary of `cells[i]` (null for none), through the real `auditItemsOf`.
 */
export async function projectedItems(
  fixture: HistoryFixture,
  blobs: BlobStore,
  entry: { version: number; at: number; user?: string },
  rows: readonly { row: DeltaAuditRow; cells: readonly ChangedCell[] | null }[],
): Promise<AuditItem[]> {
  const summaries = rows.map(({ cells }) =>
    cells === null ? null : encodeChangeSummary(buildChangeSummary(fixture.structure, cells)),
  );
  const payload = sealBody(
    encodeDelta({
      source: 'ui',
      cubes: [],
      audit: rows.map(({ row }) => row),
      effects: [],
      summaries,
    }),
    DELTA_SUMMARY_FORMAT,
  );
  const logEntry: LogEntry = {
    scenarioId: fixture.scenarioId,
    version: entry.version,
    commitId: `c${String(entry.version)}`,
    attempt: 1,
    epoch: 1,
    kind: 'delta',
    at: entry.at,
    payload,
    ...(entry.user === undefined ? {} : { user: entry.user }),
  };
  return auditItemsOf(logEntry, blobs);
}
