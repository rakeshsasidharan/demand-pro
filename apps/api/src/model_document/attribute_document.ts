import {
  AttributeMeasureSchema,
  AttributeWorksheetSchema,
  IdSchema,
  IsoDateSchema,
  LegacyScopeSchema,
  MAX_ATTRIBUTES_PER_DIMENSION,
  MainItemNameSchema,
  TimeConfigurationSchema,
  type AttributeMeasure,
  type AttributeWorksheet,
  type LegacyScope,
  type MainItemName,
  type PathStep,
  type TimeConfiguration,
} from '@demandpro/domain';
import { z } from 'zod';
import {
  decodeModelDocument,
  encodeModelDocument,
  type FormatPolicy,
} from '../event_log/stored_format';
import {
  DocumentCubeSchema,
  DocumentScenarioSchema,
  type DocumentCube,
  type DocumentScenario,
  type ModelDocument,
} from './document';

/**
 * The model document in the attribute format (tech spec §4.3, D27): standard dimensions have a
 * main item and attributes with value lists, main items carry one value-index column per
 * attribute, and the time dimension keeps its tree. It ships in two releases (§15.2): this
 * release reads the tree format (1) and the attribute format (2), and the `convert-attributes`
 * change writes format 2.
 */
export const ATTRIBUTE_MODEL_FORMAT = 2;

/** The formats a reader of model documents accepts while both are in use. */
export const ATTRIBUTE_MODEL_POLICY: FormatPolicy = {
  current: ATTRIBUTE_MODEL_FORMAT,
  previous: 1,
};

const NonEmpty = z.string().min(1, 'must not be empty');

/** One attribute with its value list as columns. */
export const DocumentAttributeSchema = z.strictObject({
  id: IdSchema,
  code: NonEmpty,
  name: NonEmpty,
  values: z.strictObject({
    ids: z.array(IdSchema),
    codes: z.array(NonEmpty),
    descriptions: z.array(NonEmpty),
    sortOrders: z.array(z.number().int()),
  }),
});
export interface DocumentAttribute {
  id: string;
  code: string;
  name: string;
  values: { ids: string[]; codes: string[]; descriptions: string[]; sortOrders: number[] };
}

/** Main items as columns, with one value-index column per attribute (positions in its list). */
export interface MainItemColumns {
  ids: string[];
  codes: string[];
  names: string[];
  sortOrders: number[];
  /** attributeId → for each main item, the position of its value in that attribute's list. */
  valueIndex: Record<string, Int32Array>;
}

export interface StandardAttributeDimension {
  id: string;
  code: string;
  name: string;
  kind: 'standard';
  mainItem: MainItemName;
  attributes: DocumentAttribute[];
  mainItems: MainItemColumns;
}

export const TIME_LEVELS = ['year', 'quarter', 'month', 'week'] as const;
export const TimeLevelSchema = z.enum(TIME_LEVELS);

/** The time dimension's members as columns; years have no parent. */
export const TimeColumnsSchema = z.strictObject({
  ids: z.array(IdSchema),
  codes: z.array(NonEmpty),
  names: z.array(NonEmpty),
  parentIds: z.array(IdSchema.nullable()),
  levels: z.array(TimeLevelSchema),
  sortOrders: z.array(z.number().int()),
  startDates: z.array(IsoDateSchema),
  endDates: z.array(IsoDateSchema),
  statuses: z.array(z.enum(['open', 'closed'])),
});
export type TimeColumns = z.infer<typeof TimeColumnsSchema>;

export interface TimeAttributeDimension {
  id: string;
  code: string;
  name: string;
  kind: 'time';
  members: TimeColumns;
}

export type AttributeDocumentDimension = StandardAttributeDimension | TimeAttributeDimension;

export const ATTRIBUTE_ID_KINDS = [
  'dimension',
  'attribute',
  'value',
  'member',
  'cube',
  'intersection',
  'measure',
  'worksheet',
  'scenario',
] as const;
export type AttributeIdKind = (typeof ATTRIBUTE_ID_KINDS)[number];

const CounterSchema = z.number().int().positive();
export const AttributeNextIdSchema = z.strictObject({
  dimension: CounterSchema,
  attribute: CounterSchema,
  value: CounterSchema,
  member: CounterSchema,
  cube: CounterSchema,
  intersection: CounterSchema,
  measure: CounterSchema,
  worksheet: CounterSchema,
  scenario: CounterSchema,
});
export type AttributeNextId = z.infer<typeof AttributeNextIdSchema>;

export interface AttributeModelDocument {
  format: typeof ATTRIBUTE_MODEL_FORMAT;
  modelVersion: number;
  nextId: AttributeNextId;
  time: TimeConfiguration;
  dimensions: AttributeDocumentDimension[];
  cubes: DocumentCube[];
  measures: AttributeMeasure[];
  worksheets: AttributeWorksheet[];
  scenarios: DocumentScenario[];
  /** Written by the conversion: a former non-leaf member id and the path it became (§4.6). */
  legacyScopes: LegacyScope[];
}

/** A document in either format, as a reader hands it out. */
export type AnyModelDocument = ModelDocument | AttributeModelDocument;

export function isAttributeDocument(
  document: AnyModelDocument,
): document is AttributeModelDocument {
  return document.format === ATTRIBUTE_MODEL_FORMAT;
}

// --- Stored shape ---------------------------------------------------------------------------

const StoredMainItemsSchema = z.strictObject({
  ids: z.array(IdSchema),
  codes: z.array(NonEmpty),
  names: z.array(NonEmpty),
  sortOrders: z.array(z.number().int()),
  /** attributeId → base64 of an `Int32Array` (little endian). */
  valueIndex: z.record(IdSchema, z.string()),
});

const StoredStandardDimensionSchema = z.strictObject({
  id: IdSchema,
  code: NonEmpty,
  name: NonEmpty,
  kind: z.literal('standard'),
  mainItem: MainItemNameSchema,
  attributes: z
    .array(DocumentAttributeSchema)
    .max(
      MAX_ATTRIBUTES_PER_DIMENSION,
      `at most ${String(MAX_ATTRIBUTES_PER_DIMENSION)} attributes`,
    ),
  mainItems: StoredMainItemsSchema,
});

const StoredTimeDimensionSchema = z.strictObject({
  id: IdSchema,
  code: NonEmpty,
  name: NonEmpty,
  kind: z.literal('time'),
  members: TimeColumnsSchema,
});

/** The stored (JSON) shape of an attribute model document, before `valueIndex` is decoded. */
export const StoredAttributeDocumentSchema = z.strictObject({
  format: z.literal(ATTRIBUTE_MODEL_FORMAT),
  modelVersion: z.number().int().nonnegative(),
  nextId: AttributeNextIdSchema,
  time: TimeConfigurationSchema,
  dimensions: z.array(
    z.discriminatedUnion('kind', [StoredStandardDimensionSchema, StoredTimeDimensionSchema]),
  ),
  cubes: z.array(DocumentCubeSchema),
  measures: z.array(AttributeMeasureSchema),
  worksheets: z.array(AttributeWorksheetSchema),
  scenarios: z.array(DocumentScenarioSchema),
  legacyScopes: z.array(LegacyScopeSchema),
});

export function encodeIndexColumn(column: Int32Array): string {
  const bytes = Buffer.alloc(column.length * 4);
  column.forEach((value, at) => bytes.writeInt32LE(value, at * 4));
  return bytes.toString('base64');
}

export function decodeIndexColumn(text: string): Int32Array {
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length % 4 !== 0) {
    throw new RangeError('a value-index column must hold whole 32-bit integers');
  }
  const column = new Int32Array(bytes.length / 4);
  for (let at = 0; at < column.length; at += 1) {
    column[at] = bytes.readInt32LE(at * 4);
  }
  return column;
}

/** Serialises an attribute document as `models/<writeId>.json.gz` content. */
export function encodeAttributeDocument(document: AttributeModelDocument): Promise<Uint8Array> {
  const rest: Record<string, unknown> = { ...document };
  delete rest['format'];
  return encodeModelDocument(
    {
      ...rest,
      dimensions: document.dimensions.map((dimension) =>
        dimension.kind === 'time'
          ? dimension
          : {
              ...dimension,
              mainItems: {
                ...dimension.mainItems,
                valueIndex: Object.fromEntries(
                  Object.entries(dimension.mainItems.valueIndex).map(([id, column]) => [
                    id,
                    encodeIndexColumn(column),
                  ]),
                ),
              },
            },
      ),
    },
    ATTRIBUTE_MODEL_FORMAT,
  );
}

/** Reads a stored document in the attribute format, with its value-index columns decoded. */
export function attributeDocumentFromStored(stored: unknown): AttributeModelDocument {
  const parsed = StoredAttributeDocumentSchema.parse(stored);
  return {
    ...parsed,
    dimensions: parsed.dimensions.map((dimension): AttributeDocumentDimension =>
      dimension.kind === 'time'
        ? dimension
        : {
            ...dimension,
            mainItems: {
              ...dimension.mainItems,
              valueIndex: Object.fromEntries(
                Object.entries(dimension.mainItems.valueIndex).map(([id, text]) => [
                  id,
                  decodeIndexColumn(text),
                ]),
              ),
            },
          },
    ),
  };
}

/**
 * Reads a stored model document in either format. The tree format comes back as the document
 * the existing code reads; the attribute format comes back checked and decoded.
 */
export async function decodeAnyDocument(
  what: string,
  stored: Uint8Array,
  policy: FormatPolicy = ATTRIBUTE_MODEL_POLICY,
): Promise<AnyModelDocument> {
  const raw = await decodeModelDocument(what, stored, policy);
  if (raw.format === ATTRIBUTE_MODEL_FORMAT) {
    return attributeDocumentFromStored(raw);
  }
  return raw as unknown as ModelDocument;
}

/** Takes `count` ids of `kind`; the input is not changed. Ids are never reused. */
export function allocateAttributeIds(
  document: AttributeModelDocument,
  kind: AttributeIdKind,
  count: number,
): { ids: string[]; document: AttributeModelDocument } {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError('count must be a non-negative integer');
  }
  const first = document.nextId[kind];
  const ids = Array.from({ length: count }, (_, offset) => String(first + offset));
  return { ids, document: { ...document, nextId: { ...document.nextId, [kind]: first + count } } };
}

/**
 * The row path an old audit row's scope member became (§4.6). A former non-leaf member is
 * looked up in `legacyScopes`; a former leaf member is a main item with the same id, so its
 * path is the one step of the dimension's main item. `undefined` when the id names neither.
 */
export function resolveLegacyScope(
  document: AttributeModelDocument,
  memberId: string,
): { dimensionId: string; path: PathStep[] } | undefined {
  const legacy = document.legacyScopes.find((scope) => scope.memberId === memberId);
  if (legacy !== undefined) {
    return { dimensionId: legacy.dimensionId, path: legacy.path };
  }
  for (const dimension of document.dimensions) {
    if (dimension.kind === 'standard' && dimension.mainItems.ids.includes(memberId)) {
      return {
        dimensionId: dimension.id,
        path: [{ attributeId: dimension.mainItem.attributeId, valueId: memberId }],
      };
    }
  }
  return undefined;
}
