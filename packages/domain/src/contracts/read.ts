import { z } from 'zod';
import {
  AttributeDimensionSchema,
  AttributeMeasureSchema,
  AttributeWorksheetSchema,
} from '../attribute_model';
import { DimensionSchema } from '../dimension';
import { MeasureDefinitionSchema } from '../measure';
import { IdSchema, VersionSchema } from '../primitives';
import { ScenarioSchema } from '../scenario';
import { TimeConfigurationSchema } from '../time_configuration';
import { WorksheetSchema } from '../worksheet';
import { CompactIntersectionsSchema, CompactMembersSchema } from './compact';

/**
 * Responses of the read endpoints, tech spec §8.1 and §8.2. Every body carries the
 * `modelVersion` it was read at; the HTTP ETag is derived from it.
 */

export const ReadCubeSchema = z.strictObject({
  id: IdSchema,
  code: z.string().min(1),
  name: z.string().min(1),
  /** Ordered, non-time; time is implicit (D14). */
  dimensionIds: z.array(IdSchema).min(1),
});
export type ReadCube = z.infer<typeof ReadCubeSchema>;

export const ReadScenarioSchema = ScenarioSchema.extend({ code: z.string().min(1) });
export type ReadScenario = z.infer<typeof ReadScenarioSchema>;

/** `GET /model`. `timeConfiguration` is null until an administrator configures time. */
export const ModelResponseSchema = z.strictObject({
  modelVersion: VersionSchema,
  dimensions: z.array(DimensionSchema),
  cubes: z.array(ReadCubeSchema),
  measures: z.array(MeasureDefinitionSchema),
  timeConfiguration: TimeConfigurationSchema.nullable(),
  scenarios: z.array(ReadScenarioSchema),
});
export type ModelResponse = z.infer<typeof ModelResponseSchema>;

/**
 * `GET /aggregators`: the custom aggregators registered in code on the server (tech spec §6.2),
 * each with the flags the measure form needs. Built-in rules are not listed.
 */
export const RegisteredAggregatorSchema = z.strictObject({
  key: z.string().min(1),
  ordered: z.boolean(),
  homogeneous: z.boolean(),
});
export type RegisteredAggregator = z.infer<typeof RegisteredAggregatorSchema>;

export const AggregatorsResponseSchema = z.strictObject({
  aggregators: z.array(RegisteredAggregatorSchema),
});
export type AggregatorsResponse = z.infer<typeof AggregatorsResponseSchema>;

/**
 * `GET /dimensions/:id/members`. Members are ordered by id; for the time dimension the
 * attribute columns `startDate`, `endDate` and `status` describe each period.
 */
export const MembersResponseSchema = z.strictObject({
  modelVersion: VersionSchema,
  dimensionId: IdSchema,
  members: CompactMembersSchema,
});
export type MembersResponse = z.infer<typeof MembersResponseSchema>;

/**
 * `GET /cubes/:id/intersections`. Each intersection is one entry per cube dimension (in
 * `dimensionIds` order): the leaf position of its member in that dimension's leaf order,
 * computed from the members payload of the same `modelVersion`.
 */
export const IntersectionsResponseSchema = z.strictObject({
  modelVersion: VersionSchema,
  cubeId: IdSchema,
  dimensionIds: z.array(IdSchema).min(1),
  intersections: CompactIntersectionsSchema,
});
export type IntersectionsResponse = z.infer<typeof IntersectionsResponseSchema>;

/** `GET /worksheets`: the worksheet definitions. The `model_version` is carried by the ETag. */
export const WorksheetsResponseSchema = z.array(WorksheetSchema);
export type WorksheetsResponse = z.infer<typeof WorksheetsResponseSchema>;

/** `GET /worksheets/:id`: one worksheet definition. */
export const WorksheetResponseSchema = WorksheetSchema;
export type WorksheetResponse = z.infer<typeof WorksheetResponseSchema>;

/**
 * The read payloads of a model in the attribute format (tech spec §4.2, D27). The routes are
 * those of the tree model; each request is answered in the format of the head model.
 */

/** The attribute model's format number, which `GET /model` names so a client can tell the two apart. */
export const ATTRIBUTE_READ_FORMAT = 2;

/** The time dimension of an attribute model: it keeps its tree of years to weeks (D3). */
export const AttributeTimeDimensionViewSchema = z.strictObject({
  id: IdSchema,
  code: z.string().min(1),
  name: z.string().min(1),
  kind: z.literal('time'),
});
export type AttributeTimeDimensionView = z.infer<typeof AttributeTimeDimensionViewSchema>;

/** A dimension as `GET /model` answers it on the attribute model. */
export const AttributeModelDimensionSchema = z.discriminatedUnion('kind', [
  AttributeDimensionSchema,
  AttributeTimeDimensionViewSchema,
]);
export type AttributeModelDimension = z.infer<typeof AttributeModelDimensionSchema>;

/**
 * `GET /model` on the attribute model (§8.1): the time dimension first, then the standard
 * dimensions with their main item name and attributes, the cubes, the measures in cube order,
 * the time configuration and the scenarios.
 */
export const AttributeModelResponseSchema = z
  .strictObject({
    format: z.literal(ATTRIBUTE_READ_FORMAT),
    modelVersion: VersionSchema,
    dimensions: z.array(AttributeModelDimensionSchema),
    cubes: z.array(ReadCubeSchema),
    measures: z.array(AttributeMeasureSchema),
    timeConfiguration: TimeConfigurationSchema,
    scenarios: z.array(ReadScenarioSchema),
  })
  .superRefine((model, ctx) => {
    model.dimensions.forEach((dimension, index) => {
      if (dimension.kind !== 'standard') {
        return;
      }
      dimension.attributes.forEach((attribute, at) => {
        if (attribute.dimensionId !== dimension.id) {
          ctx.addIssue({
            code: 'custom',
            path: ['dimensions', index, 'attributes', at, 'dimensionId'],
            message: `attribute "${attribute.id}" belongs to dimension "${dimension.id}"`,
          });
        }
      });
    });
  });
export type AttributeModelResponse = z.infer<typeof AttributeModelResponseSchema>;

/** `GET /model` in either format. */
export const AnyModelResponseSchema = z.union([ModelResponseSchema, AttributeModelResponseSchema]);
export type AnyModelResponse = z.infer<typeof AnyModelResponseSchema>;

export function isAttributeModelResponse(model: AnyModelResponse): model is AttributeModelResponse {
  return 'format' in model && model.format === ATTRIBUTE_READ_FORMAT;
}

/**
 * `GET /cubes/:id/intersections` on the attribute model (§8.2): per intersection, one entry per
 * cube dimension (in `dimensionIds` order), the position of its main item in that dimension's
 * main items list as `GET /dimensions/:id/members` sends it (`ids` order) of the same
 * `modelVersion`. Intersections come in id order.
 */
export const AttributeIntersectionsResponseSchema = z
  .strictObject({
    modelVersion: VersionSchema,
    cubeId: IdSchema,
    dimensionIds: z.array(IdSchema).min(1),
    intersections: CompactIntersectionsSchema,
  })
  .superRefine((payload, ctx) => {
    if (payload.intersections.stride !== payload.dimensionIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['intersections', 'stride'],
        message: `must be ${String(payload.dimensionIds.length)}, one entry per cube dimension`,
      });
    }
  });
export type AttributeIntersectionsResponse = z.infer<typeof AttributeIntersectionsResponseSchema>;

/** `GET /worksheets` on the attribute model: worksheets whose `rows` name a dimension and attribute. */
export const AttributeWorksheetsResponseSchema = z.array(AttributeWorksheetSchema);
export type AttributeWorksheetsResponse = z.infer<typeof AttributeWorksheetsResponseSchema>;

/** `GET /worksheets/:id` on the attribute model. */
export const AttributeWorksheetResponseSchema = AttributeWorksheetSchema;
export type AttributeWorksheetResponse = z.infer<typeof AttributeWorksheetResponseSchema>;

export const VersionsQuerySchema = z.strictObject({
  scenarioId: z.string().regex(/^[1-9]\d{0,17}$/, 'must be a numeric id'),
});
export type VersionsQuery = z.infer<typeof VersionsQuerySchema>;

export const HealthStateSchema = z.enum(['ok', 'resuming']);
export type HealthState = z.infer<typeof HealthStateSchema>;

/**
 * `GET /health`: 200 `{ status: 'ok' }`, or 503 `{ status: 'resuming' }` (§15.3). A deployed
 * environment also reports its `environment` name (for example `dev`), which the app shell shows
 * as a badge outside production (UI spec 3.1).
 */
export const HealthResponseSchema = z.strictObject({
  status: HealthStateSchema,
  environment: z.string().min(1).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
