import {
  AttributeValueSchema,
  DimensionKindSchema,
  DimensionLevelSchema,
  IdSchema,
  IsoDateSchema,
  MeasureDefinitionSchema,
  ScenarioSchema,
  TimeConfigurationSchema,
  WorksheetSchema,
  type AttributeValue,
  type DimensionKind,
  type DimensionLevel,
  type MeasureDefinition,
  type TimeConfiguration,
  type Worksheet,
} from '@demandpro/domain';
import { z } from 'zod';
import { decodeModelDocument, encodeModelDocument } from '../event_log/stored_format';
import type { FormatPolicy } from '../event_log/stored_format';

/**
 * The model as one immutable document per model version (design §13.2). Members and
 * intersections are stored as columns, which compress to almost nothing. Derived structures
 * (leaf flags, positions, indexes) are never stored: `loadModel` computes them.
 */

const NonEmpty = z.string().min(1, 'must not be empty');

/** A member code that is `null` for nothing: an absent parent, level or attribute value. */
const NullableId = IdSchema.nullable();

/** One dimension's members as parallel columns, one entry per member. */
export const MemberColumnsSchema = z.strictObject({
  ids: z.array(IdSchema),
  codes: z.array(NonEmpty),
  names: z.array(NonEmpty),
  /** `null` only for the system root "ALL". */
  parentIds: z.array(NullableId),
  /** `null` only for the system root, which sits above level 0. */
  levelIds: z.array(NullableId),
  sortOrders: z.array(z.number().int()),
  /** One column per attribute. `null` means the member has no value for it. */
  attributes: z.record(NonEmpty, z.array(AttributeValueSchema)),
  /** Time dimension only; `null` for the root. */
  startDates: z.array(IsoDateSchema.nullable()).optional(),
  endDates: z.array(IsoDateSchema.nullable()).optional(),
  statuses: z.array(z.enum(['open', 'closed']).nullable()).optional(),
});
export type MemberColumns = z.infer<typeof MemberColumnsSchema>;

export const DocumentDimensionSchema = z.strictObject({
  id: IdSchema,
  code: NonEmpty,
  name: NonEmpty,
  kind: DimensionKindSchema,
  /** Ordered top → leaf. */
  levels: z.array(DimensionLevelSchema),
  members: MemberColumnsSchema,
});
export interface DocumentDimension {
  id: string;
  code: string;
  name: string;
  kind: DimensionKind;
  levels: DimensionLevel[];
  members: MemberColumns;
}

/** A cube's intersections: ids, and one member-id column per cube dimension (in cube order). */
export const IntersectionColumnsSchema = z.strictObject({
  ids: z.array(IdSchema),
  members: z.array(z.array(IdSchema)),
});
export type IntersectionColumns = z.infer<typeof IntersectionColumnsSchema>;

export const DocumentCubeSchema = z.strictObject({
  id: IdSchema,
  code: NonEmpty,
  name: NonEmpty,
  /** Ordered, standard dimensions only; time is implicit (D14). */
  dimensionIds: z.array(IdSchema).min(1, 'a cube needs at least one non-time dimension'),
  intersections: IntersectionColumnsSchema,
});
export type DocumentCube = z.infer<typeof DocumentCubeSchema>;

export const DocumentScenarioSchema = ScenarioSchema.extend({ code: NonEmpty });
export type DocumentScenario = z.infer<typeof DocumentScenarioSchema>;

/** What an id counter counts. Today's ids come from one sequence per table, and are kept. */
export const ID_KINDS = [
  'dimension',
  'level',
  'member',
  'cube',
  'intersection',
  'measure',
  'worksheet',
  'scenario',
] as const;
export type IdKind = (typeof ID_KINDS)[number];

const CounterSchema = z.number().int().positive();
/** The next id to allocate per kind. Ids are never reused (decision 9). */
export const NextIdSchema = z.strictObject({
  dimension: CounterSchema,
  level: CounterSchema,
  member: CounterSchema,
  cube: CounterSchema,
  intersection: CounterSchema,
  measure: CounterSchema,
  worksheet: CounterSchema,
  scenario: CounterSchema,
});
export type NextId = z.infer<typeof NextIdSchema>;

/** The stored shape of every part but the columns, which are checked for length separately. */
export const ModelDocumentSchema = z.strictObject({
  format: z.number().int().positive(),
  modelVersion: z.number().int().nonnegative(),
  nextId: NextIdSchema,
  time: TimeConfigurationSchema,
  dimensions: z.array(DocumentDimensionSchema),
  cubes: z.array(DocumentCubeSchema),
  measures: z.array(MeasureDefinitionSchema),
  worksheets: z.array(WorksheetSchema),
  scenarios: z.array(DocumentScenarioSchema),
});

export interface ModelDocument {
  format: number;
  modelVersion: number;
  nextId: NextId;
  time: TimeConfiguration;
  dimensions: DocumentDimension[];
  cubes: DocumentCube[];
  measures: MeasureDefinition[];
  worksheets: Worksheet[];
  scenarios: DocumentScenario[];
}

/** The key under which a model document is stored (design §13.2). */
export function modelDocumentKey(writeId: string): string {
  return `models/${writeId}.json.gz`;
}

/** An id as the number the counter counts in, or `undefined` for an id the counter never issued. */
export function numericId(id: string): number | undefined {
  return /^[1-9]\d{0,15}$/.test(id) ? Number(id) : undefined;
}

/**
 * Takes `count` ids of `kind` from its counter. Returns the ids and the document with the counter
 * moved past them; the input is not changed. An id is never issued twice, even after its object
 * is deleted, so audit rows and bases that name it can never be confused with a newer object.
 */
export function allocateIds(
  document: ModelDocument,
  kind: IdKind,
  count: number,
): { ids: string[]; document: ModelDocument } {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError('count must be a non-negative integer');
  }
  const first = document.nextId[kind];
  const ids = Array.from({ length: count }, (_, offset) => String(first + offset));
  return { ids, document: { ...document, nextId: { ...document.nextId, [kind]: first + count } } };
}

/** The value of a member column entry as the API shows it: absent attributes are left out. */
export function memberAttributes(
  columns: MemberColumns,
  row: number,
): Record<string, AttributeValue> | undefined {
  let result: Record<string, AttributeValue> | undefined;
  for (const [name, column] of Object.entries(columns.attributes)) {
    const value = column[row];
    if (value !== null && value !== undefined) {
      (result ??= {})[name] = value;
    }
  }
  return result;
}

/** Serialises a document as `models/<writeId>.json.gz` content. */
export function encodeDocument(document: ModelDocument, format?: number): Promise<Uint8Array> {
  const rest: Record<string, unknown> = { ...document };
  delete rest['format'];
  return encodeModelDocument(rest, format);
}

/** Reads and checks the format of a stored document. The rules are checked by `validateDocument`. */
export async function decodeDocument(
  what: string,
  stored: Uint8Array,
  policy?: FormatPolicy,
): Promise<ModelDocument> {
  return (await decodeModelDocument(what, stored, policy)) as unknown as ModelDocument;
}
